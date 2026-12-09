import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import { z } from "zod";
import { manifestSchema, MAX_ASSET_BYTES, MAX_GAME_BYTES, MAX_MANIFEST_BYTES, MAX_SCENE_OBJECTS, PROTOCOL_3D_VERSION, sha256Schema } from "../../shared/protocol.ts";
import type { GameManifest } from "../../shared/protocol.ts";
import type { ReferenceFile } from "../../shared/reference-files.ts";
import { checkAccountStorage, refreshLegacyAccountStorage } from "../account-storage.ts";
import type { GenerationMode } from "../config.ts";
import { withTransaction } from "../database.ts";
import { createLocalObjectStorage, type ObjectStorage } from "../storage.ts";
import { collectValidationEvidence, validateGame, type ValidationEvidence } from "../validate-game.ts";
import { maxVideoDurationMs, maxVideoFrameBytes, maxVideoFrames } from "../videos.ts";
import { buildCover } from "./cover.ts";
import { completeModelAttempt, startModelAttempt } from "./job-usage.ts";
import { estimateModelCostUsd } from "./model-pricing.ts";
import { choose3dExample } from "./examples-3d.ts";
import { codeGame, designFeel, designGameArt, designGameUi, ModelStageError, planGame, planSchema, reviewGame, specialistPlansSchema } from "./model.ts";
import type { GameCode, GamePlan, GenerationProtocol, ModelOptions, ReferenceVideo, ReviewEvidence, ReviewViewport, RevisionContext, SourceAsset, SpecialistPlans } from "./model.ts";
import { interactionProtocolIssue } from "./playtest.ts";
import { renderReviewViewports } from "./review-visuals.ts";

const leaseMs = 30000;
const maxAttempts = 3;
const maxCodingCalls = 3;
export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export type ClaimedJob = {
  id: string;
  game_id: string;
  owner_id: string;
  prompt: string;
  mode: GenerationMode;
  protocol_version: GenerationProtocol;
  attempt: number;
  plan_json: string | null;
  specialists_json: string | null;
  video_id: string | null;
  file_id: string | null;
  base_version_id: string | null;
  feedback: string | null;
};

export function claimJob(
  db: DatabaseSync,
  mode: GenerationMode,
  targetId: string | null = null,
  now = Date.now(),
): ClaimedJob | undefined {
  const iso = new Date(now).toISOString();
  db.prepare(`
    UPDATE generation_jobs
    SET status = 'failed', step = 'interrupted', error = '生成多次中断，可以查看任务状态。', updated_at = ?, lease_until = NULL,
        retryable = CASE WHEN mode = 'live' AND plan_json IS NOT NULL THEN 1 ELSE 0 END
    WHERE mode = ? AND status = 'running' AND lease_until <= ? AND attempt >= ? + manually_resumed
  `).run(iso, mode, now, maxAttempts);

  return db.prepare(`
    UPDATE generation_jobs
    SET status = 'running', step = CASE WHEN plan_json IS NULL THEN 'planning' ELSE 'coding' END,
        attempt = attempt + 1, lease_until = ?, updated_at = ?
    WHERE id = (
      SELECT id FROM generation_jobs
      WHERE mode = ? AND (? IS NULL OR id = ?) AND attempt < ? + manually_resumed
        AND (status = 'pending' OR (status = 'running' AND lease_until <= ?))
      ORDER BY created_at, id LIMIT 1
    )
    RETURNING id, game_id, owner_id, prompt, mode, protocol_version, attempt, plan_json, specialists_json,
      video_id, file_id, base_version_id, feedback
  `).get(now + leaseMs, iso, mode, targetId, targetId, maxAttempts, now) as ClaimedJob | undefined;
}

function liveClaim(db: DatabaseSync, job: ClaimedJob, time = Date.now()) {
  return Boolean(db.prepare(`
    SELECT 1 FROM generation_jobs WHERE id = ? AND attempt = ? AND status = 'running' AND lease_until > ?
  `).get(job.id, job.attempt, time));
}


type BaseVersion = {
  context: RevisionContext;
  manifest: GameManifest;
  prefix: string;
  cover: Buffer;
};

function baselineError() {
  return new Error("基础版本的文件校验失败。");
}

async function readBaselineFile(storage: ObjectStorage, key: string, sha256: string, byteLimit: number) {
  const bytes = await storage.read(key).catch(() => { throw baselineError(); });
  if (!bytes.byteLength || bytes.byteLength > byteLimit || digest(bytes) !== sha256) throw baselineError();
  return bytes;
}

async function loadBaseVersion(db: DatabaseSync, storage: ObjectStorage, job: ClaimedJob): Promise<BaseVersion> {
  const row = db.prepare(
    "SELECT v.title, v.description, v.instructions, v.object_prefix, v.manifest_key, v.manifest_sha256 " +
    "FROM game_versions v JOIN games g ON g.id = v.game_id WHERE v.id = ? AND v.game_id = ? AND g.owner_id = ?",
  ).get(job.base_version_id, job.game_id, job.owner_id);
  if (!row || !job.base_version_id || !job.feedback) throw new Error("基础版本不存在或不可用于该任务。");

  const prefix = "games/" + job.game_id + "/versions/" + job.base_version_id;
  if (row.object_prefix !== prefix || row.manifest_key !== prefix + "/manifest.json") throw baselineError();
  const manifestBytes = await readBaselineFile(storage, row.manifest_key, String(row.manifest_sha256), MAX_MANIFEST_BYTES);
  let manifest: GameManifest;
  try {
    manifest = manifestSchema.parse(JSON.parse(manifestBytes.toString("utf8")));
  } catch {
    throw baselineError();
  }
  if (manifest.gameId !== job.game_id || manifest.versionId !== job.base_version_id || manifest.protocolVersion !== job.protocol_version) {
    throw baselineError();
  }
  const [sourceBytes, cover] = await Promise.all([
    readBaselineFile(storage, prefix + "/" + manifest.entry.path, manifest.entry.sha256, MAX_GAME_BYTES),
    readBaselineFile(storage, prefix + "/" + manifest.cover.path, manifest.cover.sha256, MAX_ASSET_BYTES),
  ]);
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(sourceBytes);
  } catch {
    throw baselineError();
  }
  return {
    manifest, prefix, cover,
    context: {
      baseVersionId: job.base_version_id,
      feedback: job.feedback,
      title: String(row.title),
      description: String(row.description),
      instructions: String(row.instructions),
      canvas: manifest.canvas,
      controls: manifest.controls,
      source,
    },
  };
}

type AssetRow = {
  id: string;
  name: string;
  object_key: string;
  sha256: string;
  width: number;
  height: number;
};

async function loadAssets(db: DatabaseSync, storage: ObjectStorage, job: ClaimedJob, needsThumbnails: boolean, base?: BaseVersion) {
  const rows = db.prepare(`
    SELECT a.id, a.name, a.object_key, a.sha256, a.width, a.height
    FROM job_assets ja JOIN assets a ON a.id = ja.asset_id AND a.owner_id = ?
    WHERE ja.job_id = ? ORDER BY ja.position
  `).all(job.owner_id, job.id) as AssetRow[];
  const thumbnail = (bytes: Buffer) => job.mode === "live" && needsThumbnails
    ? sharp(bytes).resize({ width: 640, height: 640, fit: "inside", withoutEnlargement: true }).webp({ quality: 75 }).toBuffer()
    : Buffer.alloc(0);

  if (base) {
    return Promise.all(base.manifest.assets.map(async ({ id, path, sha256 }) => {
      const object_key = base.prefix + "/" + path;
      const bytes = await readBaselineFile(storage, object_key, sha256, MAX_ASSET_BYTES);
      const original = rows.find((row) => row.id === id && row.sha256 === sha256);
      const { width, height } = original ?? await sharp(bytes).metadata();
      const image = await thumbnail(bytes);
      return { id, name: original?.name ?? id, object_key, sha256, width, height, bytes, image };
    }));
  }
  return Promise.all(rows.map(async row => {
    const bytes = await storage.read(row.object_key);
    if (digest(bytes) !== row.sha256) throw new Error("上传素材的文件校验失败。");
    const image = await thumbnail(bytes);
    return { ...row, bytes, image } satisfies SourceAsset & AssetRow & { bytes: Buffer };
  }));
}

const storedFrameSchema = z.strictObject({
  key: z.string(),
  atMs: z.int().min(0).max(maxVideoDurationMs),
  sizeBytes: z.int().min(1).max(maxVideoFrameBytes),
  sha256: sha256Schema,
});
const storedFramesSchema = z.array(storedFrameSchema).min(1).max(maxVideoFrames);
const videoRowSchema = z.object({
  name: z.string().min(1),
  duration_ms: z.int().min(1).max(maxVideoDurationMs),
  size_bytes: z.int().min(1).max(maxVideoFrames * maxVideoFrameBytes),
  frames_json: z.string(),
});

async function loadReferenceVideo(db: DatabaseSync, storage: ObjectStorage, videoId: string, ownerId: string): Promise<ReferenceVideo> {
  const row = db.prepare("SELECT name, duration_ms, size_bytes, frames_json FROM videos WHERE id = ? AND owner_id = ?")
    .get(videoId, ownerId);
  if (!row) throw new Error("参考视频不存在或不可用于该任务。");

  const verificationError = () => new Error("参考视频帧的文件校验失败。");
  const metadata = videoRowSchema.safeParse(row);
  if (!metadata.success) throw verificationError();
  const video = metadata.data;
  let frames: z.infer<typeof storedFramesSchema>;
  try {
    frames = storedFramesSchema.parse(JSON.parse(video.frames_json));
  } catch {
    throw verificationError();
  }

  const prefix = "videos/" + ownerId + "/" + videoId + "/";
  let totalSize = 0;
  let previousTime = -1;
  for (const [index, frame] of frames.entries()) {
    if (frame.key !== prefix + index + ".webp" || frame.atMs <= previousTime || frame.atMs > video.duration_ms) {
      throw verificationError();
    }
    previousTime = frame.atMs;
    totalSize += frame.sizeBytes;
  }
  if (totalSize !== video.size_bytes) throw verificationError();

  const verifiedFrames = await Promise.all(frames.map(async ({ key, atMs, sizeBytes, sha256 }) => {
    const image = await storage.read(key).catch(() => { throw verificationError(); });
    if (image.byteLength !== sizeBytes || digest(image) !== sha256) throw verificationError();
    return { atMs, image };
  }));
  return { name: video.name, durationMs: video.duration_ms, frames: verifiedFrames };
}

function candidateManifest(job: ClaimedJob, code: GameCode, versionId: string, cover: Buffer, assets: AssetRow[]): GameManifest {
  return manifestSchema.parse({
    protocolVersion: job.protocol_version,
    ...(job.protocol_version === PROTOCOL_3D_VERSION ? { scene: { maxObjects: MAX_SCENE_OBJECTS } }
      : job.mode === "live" ? { pointer: "absolute" } : {}),
    gameId: job.game_id,
    versionId,
    entry: { path: "game.js", sha256: digest(code.source) },
    cover: { path: "cover.webp", sha256: digest(cover) },
    assets: assets.map(({ id, sha256 }) => ({ id, path: "assets/" + id + ".webp", sha256 })),
    canvas: { width: code.width, height: code.height },
    controls: code.controls,
  });
}

function readableError(error: unknown, maxLength = 260) {
  const message = error instanceof Error ? error.message : "未知错误";
  return message.replace(/[\x00-\x1F]+/g, " ").slice(0, maxLength);
}

function recoverableModelError(error: unknown): error is ModelStageError {
  return error instanceof ModelStageError && (error.kind === "timeout" || error.kind === "transient");
}

function reserveCodingCall(db: DatabaseSync, job: ClaimedJob, automaticRetry: boolean) {
  const retry = automaticRetry ? 1 : 0;
  return db.prepare(`
    UPDATE generation_jobs
    SET coding_calls = coding_calls + 1, automatic_retries = automatic_retries + ?
    WHERE id = ? AND attempt = ? AND status = 'running' AND lease_until > ?
      AND coding_calls < ? AND automatic_retries + ? <= 1
  `).run(retry, job.id, job.attempt, Date.now(), maxCodingCalls, retry).changes === 1;
}

function reviewChecks(run: ValidationEvidence, visualSummary: string | undefined): ReviewEvidence {
  const smoke = run.smoke;
  const replay = run.playtest;
  const inputs = [...new Set(smoke.inputs.flatMap(({ keys, pointer }) => [
    ...keys, ...(pointer ? [pointer.primary ? "鼠标主键" : "鼠标移动"] : []),
  ]))];
  const interactionChecks: ReviewEvidence["checks"] = (run.interactionTests ?? []).map((test, index) => ({
    id: "interaction-" + (index + 1), outcome: "passed",
    detail: (`「${test.name}」种子 ${test.seed}，执行 ${test.actionsExecuted} 步、${test.framesExecuted} 帧，${test.checks.length} 项场景或文字检查通过。`
      + test.observations.join(" ")).slice(0, 360),
  }));
  return { checks: [
    { id: "runtime-smoke", outcome: "passed",
      detail: `QuickJS 种子 ${smoke.seed}，执行 ${smoke.inputs.length} 次输入（${inputs.join("、") || "空输入"}）。初始状态 ${smoke.initialStatus}，结束状态 ${smoke.finalStatus}。` },
    replay ? { id: "core-playtest", outcome: "passed",
      detail: `独立重放种子 ${replay.seed}，执行 ${replay.actionsExecuted} 步、${replay.framesExecuted} 帧。预期 ${replay.expected}，实际 ${replay.actual}。` }
      : { id: "core-playtest", outcome: "not_run", detail: "方案未提供有预期结局的可执行试玩步骤。" },
    ...interactionChecks,
    visualSummary ? { id: "visual-method", outcome: "passed", detail: visualSummary }
      : { id: "visual-method", outcome: "not_run", detail: "本次未能生成画面证据，视觉表现待试玩验证。" },
  ] };
}

export async function runJob(
  db: DatabaseSync,
  dataDir: string,
  job: ClaimedJob,
  options: ModelOptions,
  storage: ObjectStorage = createLocalObjectStorage(dataDir),
  { bypassAccountQuotas = false }: { bypassAccountQuotas?: boolean } = {},
): Promise<void> {
  let sequence = 0;
  const heartbeat = setInterval(() => {
    const time = Date.now();
    try {
      db.prepare(`
        UPDATE generation_jobs SET lease_until = ?
        WHERE id = ? AND attempt = ? AND status = 'running' AND lease_until > ?
      `).run(time + leaseMs, job.id, job.attempt, time);
    } catch (error) {
      console.error(JSON.stringify({ event: "job_heartbeat_error", jobId: job.id, attempt: job.attempt, code: (error as { code?: string }).code ?? "UNKNOWN" }));
    }
  }, 5000).unref();

  function optionsFor(role: string, step: string): ModelOptions {
    let requests = 0;
    return {
      ...options,
      onModelAttemptStart(request) {
        const requestStep = requests++ === 0 ? step : step + "-http-retry";
        function logWriteFailure(action: "start" | "complete") {
          console.error(JSON.stringify({
            event: "model_usage_write_failed", action, jobId: job.id, attempt: job.attempt, role, step: requestStep,
          }));
        }

        let attemptId: number | bigint | undefined;
        try {
          attemptId = startModelAttempt(db, job, role, requestStep, request);
        } catch {
          logWriteFailure("start");
        }

        let observer: ReturnType<NonNullable<ModelOptions["onModelAttemptStart"]>>;
        try {
          observer = options.onModelAttemptStart?.(request);
        } catch {
          // Carry on with usage recording if a caller's observer throws.
        }

        return (report) => {
          try {
            const id = attemptId ?? startModelAttempt(db, job, role, requestStep, request);
            completeModelAttempt(db, id, report, estimateModelCostUsd(report, options.pricing));
          } catch {
            logWriteFailure("complete");
          }
          if (typeof observer === "function") observer(report);
        };
      },
    };
  }

  function persistStep(role: string, step: string, status: string, summary: string, elapsed?: number) {
    if (!liveClaim(db, job)) throw new Error("当前任务租约已失效。");
    const at = new Date().toISOString();
    db.prepare("UPDATE generation_jobs SET step = ?, updated_at = ? WHERE id = ?").run(step, at, job.id);
    db.prepare(`
      INSERT INTO agent_steps (job_id, attempt, sequence, role, step, status, summary, duration_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(job.id, job.attempt, sequence++, role, step, status, summary.slice(0, 360), elapsed ?? null, at);
  }

  function reportStep(role: string, step: string, status: string, elapsed?: number) {
    console.info(JSON.stringify({ event: "generation_step", jobId: job.id, attempt: job.attempt, mode: job.mode, role, step, status, durationMs: elapsed }));
  }

  function event(role: string, step: string, status: string, summary: string, elapsed?: number) {
    withTransaction(db, () => persistStep(role, step, status, summary, elapsed));
    reportStep(role, step, status, elapsed);
  }

  try {
    const offline = job.mode === "offline";
    if (offline && job.base_version_id) throw new Error("按版本反馈改版仅支持真实模型生成。");
    if (offline && job.video_id) throw new Error("参考视频仅支持真实模型生成。");
    if (offline && job.file_id) throw new Error("参考文件仅支持真实模型生成。");
    const savedPlan = job.plan_json === null ? undefined : planSchema.parse(JSON.parse(job.plan_json));
    const drafts: Partial<SpecialistPlans> = offline || job.specialists_json == null
      ? {}
      : specialistPlansSchema.partial().parse(JSON.parse(job.specialists_json));
    const needsArt = !offline && !drafts.art;
    const artRole = "游戏美术 Agent";
    if (!savedPlan) {
      const liveSummary = job.base_version_id ? "正在根据作者反馈规划指定版本的修改。"
        : job.video_id ? "正在结合创意与参考视频画面，拆解核心机制。" : "正在读取创意与素材，拆解核心机制。";
      event("玩法设计 Agent", "planning", "running", offline ? "正在匹配内置演示模板。" : liveSummary);
    }
    const beganLoading = Date.now();
    let base: BaseVersion | undefined;
    let assets: Awaited<ReturnType<typeof loadAssets>>;
    try {
      base = job.base_version_id ? await loadBaseVersion(db, storage, job) : undefined;
      assets = await loadAssets(db, storage, job, !savedPlan || needsArt, base);
    } catch (error) {
      if (!offline && !savedPlan) {
        event("玩法设计 Agent", "planning", "failed", readableError(error), Date.now() - beganLoading);
      } else if (needsArt) {
        event(artRole, "designing-art", "failed", readableError(error), Date.now() - beganLoading);
      }
      throw error;
    }

    let video: ReferenceVideo | undefined;
    let referenceFile: ReferenceFile | undefined;
    async function readVideo() {
      if (job.video_id) video ??= await loadReferenceVideo(db, storage, job.video_id, job.owner_id);
      return video;
    }

    function readFile() {
      if (!job.file_id) return undefined;
      referenceFile ??= db.prepare('SELECT name, format, content AS text FROM reference_files WHERE id = ? AND owner_id = ?')
        .get(job.file_id, job.owner_id) as ReferenceFile | undefined;
      if (!referenceFile) throw new Error("参考文件不存在或不可用于该任务。");
      return referenceFile;
    }

    let plan: GamePlan;
    let began: number;
    if (savedPlan) {
      plan = savedPlan;
    } else {
      began = Date.now();
      try {
        const planningVideo = base ? undefined : await readVideo();
        plan = await planGame(job.mode, optionsFor("玩法设计 Agent", "planning"), job.prompt, assets, job.protocol_version, planningVideo, base?.context, readFile());
      } catch (error) {
        event("玩法设计 Agent", "planning", "failed", readableError(error), Date.now() - began);
        throw error;
      }
      if (plan.interactionTests) {
        const incompatible: string[] = [];
        plan.interactionTests = plan.interactionTests.filter(test => {
          const issue = interactionProtocolIssue(test, job.protocol_version);
          if (!issue) return true;
          incompatible.push(test.name + "（" + issue + "）");
          return false;
        });
        if (incompatible.length) {
          event("玩法设计 Agent", "planning", "succeeded",
            "以下关键操作与所选游戏协议不匹配，留待人工试玩：" + incompatible.join("、"));
        }
      }
      const saved = db.prepare(`
        UPDATE generation_jobs SET plan_json = ?
        WHERE id = ? AND attempt = ? AND status = 'running' AND lease_until > ?
      `).run(JSON.stringify(plan), job.id, job.attempt, Date.now());
      if (saved.changes !== 1) throw new Error("保存玩法方案时任务租约已失效。");
      event("玩法设计 Agent", "planning", "succeeded", plan.mechanics, Date.now() - began);
      event("玩法设计 Agent", "planning", "succeeded",
        "试玩时请检查：" + plan.previewCheck + (plan.assetUse ? " 素材用途：" + plan.assetUse : ""));
    }

    const designBrief = job.feedback ? job.prompt + "\n本轮作者反馈：" + job.feedback : job.prompt;
    let specialists: SpecialistPlans | undefined;
    if (!offline) {
      async function saveDesign<K extends keyof SpecialistPlans>(
        key: K, role: string, step: string, generate: (modelOptions: ModelOptions) => Promise<SpecialistPlans[K]>,
        summarize: (result: SpecialistPlans[K]) => string,
      ) {
        if (drafts[key]) return;
        const startedAt = Date.now();
        event(role, step, "running", "正在根据核心玩法完善首版设计。");
        try {
          const result = await generate(optionsFor(role, step));
          drafts[key] = result;
          const saved = db.prepare(`
            UPDATE generation_jobs SET specialists_json = ?
            WHERE id = ? AND attempt = ? AND status = 'running' AND lease_until > ?
          `).run(JSON.stringify(drafts), job.id, job.attempt, Date.now());
          if (saved.changes !== 1) throw new Error("保存专项方案时任务租约已失效。");
          event(role, step, "succeeded", summarize(result), Date.now() - startedAt);
        } catch (error) {
          if (liveClaim(db, job)) event(role, step, "failed", readableError(error), Date.now() - startedAt);
          throw error;
        }
      }
      const results = await Promise.allSettled([
        saveDesign("feel", "手感设计 Agent", "designing-feel",
          modelOptions => designFeel(modelOptions, designBrief, plan, job.protocol_version), result => result.timing),
        saveDesign("ui", "局内界面 Agent", "designing-ui",
          modelOptions => designGameUi(modelOptions, designBrief, plan, assets, job.protocol_version), result => result.layout),
        saveDesign("art", artRole, "designing-art",
          async modelOptions => designGameArt(modelOptions, designBrief, plan, assets, job.protocol_version, await readVideo(), readFile()),
          result => result.direction),
      ]);
      const failures = results.filter(result => result.status === "rejected");
      if (failures.length) {
        const failure = failures.find(result => !recoverableModelError(result.reason)) ?? failures[0];
        throw failure.reason;
      }
      specialists = specialistPlansSchema.parse(drafts);
    }

    const versionId = randomUUID();
    let code: GameCode | undefined;
    const sceneTheme = job.protocol_version === PROTOCOL_3D_VERSION ? choose3dExample(job.prompt) : undefined;
    let cover = base?.cover;
    let manifest: GameManifest | undefined;
    let repair: { issue: string; previous?: GameCode } | undefined;
    let candidateFailure: unknown;
    const role = "游戏编程 Agent";

    async function generateCode(step: "coding" | "repairing", summary: string) {
      let transientFailure: ModelStageError | undefined;
      while (reserveCodingCall(db, job, transientFailure !== undefined)) {
        const startedAt = Date.now();
        event(role, step, "running", transientFailure ? "正在沿用玩法方案重试暂时失败的编程调用。" : summary);
        let result: GameCode;
        try {
          const modelOptions = optionsFor(role, transientFailure ? step + "-retry" : step);
          result = await codeGame(job.mode, modelOptions, job.prompt, assets, plan, repair, job.protocol_version, base?.context, specialists);
        } catch (error) {
          event(role, step, "failed", readableError(error), Date.now() - startedAt);
          if (offline || transientFailure || !recoverableModelError(error)) throw error;
          transientFailure = error;
          continue;
        }
        event(role, step, "succeeded",
          result.title + (offline ? "。已组装离线模板入口。" : "。已生成游戏入口。"), Date.now() - startedAt);
        return result;
      }
      if (transientFailure) throw transientFailure;
    }

    // Each candidate and transient retry reserves one call from the same persisted budget.
    while (true) {
      const step = repair ? "repairing" : "coding";
      const codingSummary = repair
        ? repair.previous ? "正在根据运行校验或试玩反馈修复候选代码。" : "正在根据模型返回的错误重新生成候选代码。"
        : savedPlan ? "正在沿用已保存的玩法方案继续编程。"
          : offline ? "正在组装内置模板入口和素材。" : "正在实现玩法和交互反馈。";
      let candidate: GameCode | undefined;
      try {
        candidate = await generateCode(step, codingSummary);
      } catch (error) {
        if (!(error instanceof ModelStageError) || error.kind !== "output") throw error;
        candidateFailure = error;
        repair = { issue: readableError(error), previous: code };
        continue;
      }
      if (!candidate) throw candidateFailure ?? new ModelStageError("编程调用已达到本轮次数上限。", "transient");
      code = candidate;
      cover ??= await buildCover(job.prompt, assets[0]?.bytes, sceneTheme);
      began = Date.now();
      event("产物校验", "validating", "running", plan.interactionTests?.length
        ? "正在隔离环境中执行运行检查和关键操作重放。"
        : plan.playtest ? "正在隔离环境中执行运行检查和核心玩法测试。" : "正在隔离环境中执行初始化和有限帧。");
      let run: ValidationEvidence | undefined;
      try {
        manifest = candidateManifest(job, code, versionId, cover, assets);
        if (specialists) {
          run = await collectValidationEvidence(code.source, manifest, plan.playtest, plan.interactionTests);
          if (run.smoke.initialStatus !== "playing") throw new Error("游戏初始化就进入结算，玩家无法开始试玩。");
        } else {
          await validateGame(code.source, manifest, plan.playtest, plan.interactionTests);
        }
        event("产物校验", "validating", "succeeded", plan.interactionTests?.length
          ? "产物通过协议、运行及关键操作检查。"
          : plan.playtest ? "产物通过协议、运行和核心玩法测试。" : "产物通过协议和运行检查。", Date.now() - began);
      } catch (error) {
        const issue = readableError(error);
        event("产物校验", "validating", "failed", issue, Date.now() - began);
        candidateFailure = error;
        repair = { issue: readableError(error, 1024), previous: code };
        continue;
      }
      if (!specialists || !run) break;

      const reviewRole = "试玩验收 Agent";
      const reviewStart = Date.now();
      event(reviewRole, "reviewing", "running", "正在核对实际输入、运行结果和操作画面。");
      let viewports: ReviewViewport[];
      try {
        viewports = await renderReviewViewports(manifest, run, assets);
      } catch {
        viewports = [];
      }
      viewports = viewports.filter(view => view.image.length <= 512 * 1024);
      const visualSummary = viewports.length === 0 ? undefined
        : job.protocol_version === PROTOCOL_3D_VERSION
          ? "画面是 QuickJS 帧的 3D 相机投影预览，表现近似几何、颜色、表面文字位置及 HUD。纹理、遮挡、精确字体及光照待实机验证。"
          : "画面由已验证的 QuickJS 2D 帧按绘图顺序生成，包括实际引用的图片。";
      let review;
      try {
        review = await reviewGame(optionsFor(reviewRole, "reviewing"), designBrief, plan, specialists, reviewChecks(run, visualSummary), job.protocol_version, viewports);
      } catch (error) {
        event(reviewRole, "reviewing", "failed", readableError(error), Date.now() - reviewStart);
        throw error;
      }
      const notes = review.findings.map(finding => finding.issue).join("。");
      event(reviewRole, "reviewing", review.verdict === "ready" ? "succeeded" : "failed",
        [review.summary, notes].filter(Boolean).join(" "), Date.now() - reviewStart);
      if (review.verdict === "ready") break;
      const issues = review.findings.filter(finding => finding.severity === "blocking")
        .map(finding => "[" + finding.evidenceId + "] " + finding.issue).join("。");
      candidateFailure = new Error("试玩验收仍有阻碍试玩的问题。" + issues);
      repair = { issue: issues, previous: code };
    }
    if (!code || !manifest || !cover) throw new Error("游戏产物尚未准备好。");

    began = Date.now();
    event("对象存储", "uploading", "running", "正在保存游戏入口、素材和版本协议。");
    const prefix = "games/" + job.game_id + "/versions/" + versionId;
    const manifestKey = prefix + "/manifest.json";
    const coverKey = prefix + "/cover.webp";
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
    const files = [
      { key: prefix + "/game.js", data: Buffer.from(code.source) },
      { key: coverKey, data: cover },
      ...assets.map(asset => ({ key: prefix + "/assets/" + asset.id + ".webp", data: asset.bytes })),
    ];
    const storageBytes = files.reduce((sum, { data }) => sum + data.byteLength, manifestBytes.byteLength);
    const written = new Set<string>();
    async function writeVerified({ key, data }: { key: string; data: Buffer }) {
      await storage.write(key, data);
      written.add(key);
      if (digest(await storage.read(key)) !== digest(data)) {
        throw new Error("写入对象后未能通过完整性检查。");
      }
    }

    const metadata = code;
    const protocolVersion = manifest.protocolVersion;
    let uploadDuration = 0;
    try {
      if (!bypassAccountQuotas) {
        await refreshLegacyAccountStorage(db, storage, job.owner_id);
        checkAccountStorage(db, job.owner_id, storageBytes);
      }
      const results = await Promise.allSettled(files.map(writeVerified));
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }
      await writeVerified({ key: manifestKey, data: manifestBytes });

      uploadDuration = Date.now() - began;
      withTransaction(db, () => {
        if (!liveClaim(db, job)) throw new Error("保存版本时任务租约已失效。");
        if (!bypassAccountQuotas) checkAccountStorage(db, job.owner_id, storageBytes);
        const at = new Date().toISOString();
        db.prepare(`
          INSERT INTO game_versions (id, game_id, job_id, object_prefix, manifest_key, manifest_sha256, protocol_version,
            title, description, cover_key, tags_json, instructions, validated_at, storage_bytes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(versionId, job.game_id, job.id, prefix, manifestKey, digest(manifestBytes), protocolVersion,
          metadata.title, metadata.description, coverKey, JSON.stringify(metadata.tags), metadata.instructions, at, storageBytes);
        persistStep("对象存储", "uploading", "succeeded", "游戏入口与素材已写入版本对象路径。", uploadDuration);
        db.prepare(`
          UPDATE generation_jobs SET status = 'succeeded', step = 'ready', version_id = ?, error = NULL,
            updated_at = ?, lease_until = NULL WHERE id = ?
        `).run(versionId, at, job.id);
      });
    } catch (error) {
      const cleanup = await Promise.allSettled([...written].map(key => storage.remove(key)));
      if (cleanup.some(result => result.status === "rejected")) {
        console.error(JSON.stringify({ event: "generation_cleanup_error", jobId: job.id, attempt: job.attempt, versionId }));
      }
      if (liveClaim(db, job)) event("对象存储", "uploading", "failed", readableError(error), Date.now() - began);
      throw error;
    }
    reportStep("对象存储", "uploading", "succeeded", uploadDuration);
    console.info(JSON.stringify({ event: "generation_finished", jobId: job.id, attempt: job.attempt, versionId, gameId: job.game_id, status: "succeeded" }));
  } catch (error) {
    const failed = db.prepare(`
      UPDATE generation_jobs SET status = 'failed', error = ?, updated_at = ?, lease_until = NULL,
        retryable = CASE WHEN ? = 1 AND mode = 'live' AND plan_json IS NOT NULL
          AND step IN ('designing-feel', 'designing-ui', 'designing-art', 'coding', 'repairing', 'reviewing') THEN 1 ELSE 0 END
      WHERE id = ? AND attempt = ? AND status = 'running' AND lease_until > ?
    `).run(readableError(error), new Date().toISOString(), recoverableModelError(error) ? 1 : 0,
      job.id, job.attempt, Date.now());
    if (failed.changes === 1) {
      console.error(JSON.stringify({ event: "generation_finished", status: "failed", jobId: job.id, attempt: job.attempt }));
    }
  } finally {
    clearInterval(heartbeat);
  }
}
