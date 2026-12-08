import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import { manifestSchema, MAX_SCENE_OBJECTS, PROTOCOL_3D_VERSION } from "../../shared/protocol.ts";
import type { GameManifest } from "../../shared/protocol.ts";
import type { GenerationMode } from "../config.ts";
import { withTransaction } from "../database.ts";
import { createLocalObjectStorage, type ObjectStorage } from "../storage.ts";
import { validateGame } from "../validate-game.ts";
import { buildCover } from "./cover.ts";
import { choose3dExample } from "./examples-3d.ts";
import { codeGame, ModelStageError, planGame, planSchema } from "./model.ts";
import type { GameCode, GamePlan, GenerationProtocol, ModelOptions, SourceAsset } from "./model.ts";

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
    RETURNING id, game_id, owner_id, prompt, mode, protocol_version, attempt, plan_json
  `).get(now + leaseMs, iso, mode, targetId, targetId, maxAttempts, now) as ClaimedJob | undefined;
}

function liveClaim(db: DatabaseSync, job: ClaimedJob, time = Date.now()) {
  return Boolean(db.prepare(`
    SELECT 1 FROM generation_jobs WHERE id = ? AND attempt = ? AND status = 'running' AND lease_until > ?
  `).get(job.id, job.attempt, time));
}

type AssetRow = {
  id: string;
  name: string;
  object_key: string;
  sha256: string;
  width: number;
  height: number;
};

async function loadAssets(db: DatabaseSync, storage: ObjectStorage, job: ClaimedJob, needsPlanning: boolean) {
  const rows = db.prepare(`
    SELECT a.id, a.name, a.object_key, a.sha256, a.width, a.height
    FROM job_assets ja JOIN assets a ON a.id = ja.asset_id AND a.owner_id = ?
    WHERE ja.job_id = ? ORDER BY ja.position
  `).all(job.owner_id, job.id) as AssetRow[];
  return Promise.all(rows.map(async row => {
    const bytes = await storage.read(row.object_key);
    if (digest(bytes) !== row.sha256) throw new Error("上传素材的文件校验失败。");
    const image = job.mode === "live" && needsPlanning
      ? await sharp(bytes).resize({ width: 640, height: 640, fit: "inside", withoutEnlargement: true }).webp({ quality: 75 }).toBuffer()
      : Buffer.alloc(0);
    return { ...row, bytes, image } satisfies SourceAsset & AssetRow & { bytes: Buffer };
  }));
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

function readableError(error: unknown) {
  const message = error instanceof Error ? error.message : "未知错误";
  return message.replace(/[\x00-\x1F]+/g, " ").slice(0, 260);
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

export async function runJob(
  db: DatabaseSync,
  dataDir: string,
  job: ClaimedJob,
  options: ModelOptions,
  storage: ObjectStorage = createLocalObjectStorage(dataDir),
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

  function event(role: string, step: string, status: string, summary: string, elapsed?: number) {
    withTransaction(db, () => {
      if (!liveClaim(db, job)) throw new Error("当前任务租约已失效。");
      const at = new Date().toISOString();
      db.prepare("UPDATE generation_jobs SET step = ?, updated_at = ? WHERE id = ?").run(step, at, job.id);
      db.prepare(`
        INSERT INTO agent_steps (job_id, attempt, sequence, role, step, status, summary, duration_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(job.id, job.attempt, sequence++, role, step, status, summary.slice(0, 360), elapsed ?? null, at);
    });
    console.info(JSON.stringify({ event: "generation_step", jobId: job.id, attempt: job.attempt, mode: job.mode, role, step, status, durationMs: elapsed }));
  }

  try {
    const offline = job.mode === "offline";
    const savedPlan = job.plan_json === null ? undefined : planSchema.parse(JSON.parse(job.plan_json));
    if (!savedPlan) {
      event("玩法设计 Agent", "planning", "running", offline ? "正在匹配内置演示模板。" : "正在读取创意与素材，拆解核心机制。");
    }
    const assets = await loadAssets(db, storage, job, savedPlan === undefined);
    let plan: GamePlan;
    let began: number;
    if (savedPlan) {
      plan = savedPlan;
    } else {
      began = Date.now();
      try {
        plan = await planGame(job.mode, options, job.prompt, assets, job.protocol_version);
      } catch (error) {
        event("玩法设计 Agent", "planning", "failed", readableError(error), Date.now() - began);
        throw error;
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

    const versionId = randomUUID();
    let code: GameCode | undefined;
    const sceneTheme = job.protocol_version === PROTOCOL_3D_VERSION ? choose3dExample(job.prompt) : undefined;
    let cover: Buffer | undefined;
    let manifest: GameManifest | undefined;
    let repair: { issue: string; previous?: GameCode } | undefined;
    const role = "游戏编程 Agent";

    async function generateCode(step: "coding" | "repairing", summary: string) {
      let transientFailure: ModelStageError | undefined;
      while (reserveCodingCall(db, job, transientFailure !== undefined)) {
        const startedAt = Date.now();
        event(role, step, "running", transientFailure ? "正在沿用玩法方案重试暂时失败的编程调用。" : summary);
        let result: GameCode;
        try {
          result = await codeGame(job.mode, options, job.prompt, assets, plan, repair, job.protocol_version);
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
      throw transientFailure ?? new ModelStageError("编程调用已达到本轮次数上限。", "transient");
    }

    for (let round = 0; round < 2; round += 1) {
      const step = round === 0 ? "coding" : "repairing";
      const codingSummary = repair
        ? repair.previous ? "正在根据运行校验结果修复候选代码。" : "正在根据模型返回的错误重新生成候选代码。"
        : savedPlan ? "正在沿用已保存的玩法方案继续编程。"
          : offline ? "正在组装内置模板入口和素材。" : "正在实现玩法和交互反馈。";
      try {
        code = await generateCode(step, codingSummary);
      } catch (error) {
        if (round === 1 || !(error instanceof ModelStageError) || error.kind !== "output") throw error;
        repair = { issue: readableError(error) };
        continue;
      }
      cover ??= await buildCover(job.prompt, assets[0]?.bytes, sceneTheme);
      began = Date.now();
      event("产物校验", "validating", "running", plan.playtest
        ? "正在隔离环境中执行运行检查和核心玩法测试。" : "正在隔离环境中执行初始化和有限帧。");
      try {
        manifest = candidateManifest(job, code, versionId, cover, assets);
        await validateGame(code.source, manifest, plan.playtest);
        event("产物校验", "validating", "succeeded", plan.playtest
          ? "产物通过协议、运行和核心玩法测试，可以交给作者试玩。"
          : "产物通过协议和运行检查，具体玩法请在草稿中试玩。", Date.now() - began);
        break;
      } catch (error) {
        const issue = readableError(error);
        event("产物校验", "validating", "failed", issue, Date.now() - began);
        if (round === 1) throw error;
        repair = { issue, previous: code };
      }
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
    async function writeVerified({ key, data }: { key: string; data: Buffer }) {
      await storage.write(key, data);
      if (digest(await storage.read(key)) !== digest(data)) {
        throw new Error("写入对象后未能通过完整性检查。");
      }
    }
    const results = await Promise.allSettled(files.map(writeVerified));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
    await writeVerified({ key: manifestKey, data: manifestBytes });

    const metadata = code;
    event("对象存储", "uploading", "succeeded", "游戏入口与素材已写入版本对象路径。", Date.now() - began);
    withTransaction(db, () => {
      if (!liveClaim(db, job)) throw new Error("保存版本时任务租约已失效。");
      const at = new Date().toISOString();
      db.prepare(`
        INSERT INTO game_versions (id, game_id, job_id, object_prefix, manifest_key, manifest_sha256, protocol_version,
          title, description, cover_key, tags_json, instructions, validated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(versionId, job.game_id, job.id, prefix, manifestKey, digest(manifestBytes), manifest.protocolVersion,
        metadata.title, metadata.description, coverKey, JSON.stringify(metadata.tags), metadata.instructions, at);
      db.prepare(`
        UPDATE generation_jobs SET status = 'succeeded', step = 'ready', version_id = ?, error = NULL,
          updated_at = ?, lease_until = NULL WHERE id = ?
      `).run(versionId, at, job.id);
    });
    console.info(JSON.stringify({ event: "generation_finished", jobId: job.id, attempt: job.attempt, versionId, gameId: job.game_id, status: "succeeded" }));
  } catch (error) {
    const failed = db.prepare(`
      UPDATE generation_jobs SET status = 'failed', error = ?, updated_at = ?, lease_until = NULL,
        retryable = CASE WHEN ? = 1 AND mode = 'live' AND plan_json IS NOT NULL
          AND step IN ('coding', 'repairing') THEN 1 ELSE 0 END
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
