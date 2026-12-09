import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { manifestSchema, PROTOCOL_3D_VERSION } from "../../shared/protocol.ts";
import { createGameRuntime } from "../../shared/runtime.ts";
import { createApp } from "../app.ts";
import { openDatabase } from "../database.ts";
import { createLocalObjectStorage, type ObjectStorage } from "../storage.ts";
import { examples3d } from "./examples-3d.ts";
import { importPublishedDemos } from "./published-demos.ts";
import { claimJob, digest, runJob } from "./worker.ts";

const examples = [
  { prompt: examples3d["prism-maze"].prompt, requestId: "demo-v2-prism-maze" },
  { prompt: examples3d["amber-relay"].prompt, requestId: "demo-v2-amber-relay" },
  { prompt: examples3d["relay-arena"].prompt, requestId: "demo-v2-relay-arena" },
];
const email = "arcade@looproom.local";

async function getSeedPassword(dataDir: string) {
  await mkdir(dataDir, { recursive: true });
  const path = join(dataDir, "demo-publisher-key");
  try {
    await writeFile(path, randomBytes(30).toString("base64url"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return readFile(path, "utf8");
}

async function smokePreview(app: ReturnType<typeof createApp>, versionId: string, cookie: string) {
  const draft = await app.inject({ url: "/api/versions/" + versionId, headers: { cookie } });
  if (draft.statusCode !== 200) throw new Error("无法打开作者预览。");
  const { manifestUrl, manifestSha256 } = draft.json<{ manifestUrl: string; manifestSha256: string }>();
  const response = await app.inject({ url: manifestUrl, headers: { cookie } });
  if (response.statusCode !== 200 || digest(response.rawPayload) !== manifestSha256) {
    throw new Error("预览清单无法读取或摘要不匹配。");
  }
  const manifest = manifestSchema.parse(response.json());
  if (manifest.protocolVersion !== PROTOCOL_3D_VERSION) throw new Error("演示预览应使用 3D 协议。");
  const entry = await app.inject({ url: manifestUrl.slice(0, -"manifest.json".length) + manifest.entry.path, headers: { cookie } });
  if (entry.statusCode !== 200 || digest(entry.rawPayload) !== manifest.entry.sha256) {
    throw new Error("预览入口无法读取或摘要不匹配。");
  }
  const game = await createGameRuntime(entry.body, manifest);
  try {
    if (game.init(19).status !== "playing" || game.tick(["KeyW"], { dx: 3, dy: 0, primary: false }).status !== "playing") {
      throw new Error("演示游戏无法开始试玩。");
    }
  } finally {
    game.dispose();
  }
}

export async function setupDemo(dataDir: string, storage: ObjectStorage = createLocalObjectStorage(dataDir)) {
  const db = openDatabase(dataDir);
  try {
    await seedBuiltInDemos(db, dataDir, storage);
    await importPublishedDemos(db, storage);
  } finally {
    db.close();
  }
}

async function seedBuiltInDemos(db: DatabaseSync, dataDir: string, storage: ObjectStorage) {
  const count = db.prepare(`
    SELECT COUNT(*) AS count
    FROM generation_jobs
    JOIN users ON users.id = generation_jobs.owner_id
    JOIN games ON games.id = generation_jobs.game_id
    WHERE users.email = ? AND generation_jobs.request_id IN (?, ?, ?)
      AND games.published_version_id = generation_jobs.version_id
  `).get(email, ...examples.map(example => example.requestId)) as { count: number };

  if (count.count === examples.length) return;

  let verifiedExampleVersion: string | undefined;
  const app = createApp({
    dataDir, storage, mode: "offline", logger: false, bypassAccountQuotas: true,
    moderateContent: async ({ versionId }) => versionId === verifiedExampleVersion
      ? { status: "approved", reason: "已校验仓库内置示例。" }
      : { status: "rejected", reason: "该版本不属于已验证的内置示例。" },
  });
  try {
    const password = await getSeedPassword(dataDir);
    const account = { email, password, name: "回路编辑部" };
    let session = await app.inject({ method: "POST", url: "/api/login", payload: { email, password } });
    if (session.statusCode !== 200) {
      session = await app.inject({ method: "POST", url: "/api/register", payload: account });
    }
    const setCookie = session.headers["set-cookie"];
    const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(";")[0];
    if (!cookie) throw new Error("初始化演示创作者失败（HTTP " + session.statusCode + "）。");

    for (const example of examples) {
      const submit = (gameId?: string) => app.inject({
        method: "POST",
        url: "/api/jobs",
        headers: { cookie },
        payload: { prompt: example.prompt, assetIds: [], requestId: example.requestId, gameId, protocolVersion: PROTOCOL_3D_VERSION },
      });
      let created = await submit();
      if (created.statusCode >= 300) throw new Error("初始化演示任务失败：" + created.body);
      let current = created.json<{ id: string; gameId: string; status: string }>();
      if (current.status === "failed") {
        db.prepare("UPDATE generation_jobs SET request_id = NULL WHERE id = ? AND status = 'failed'").run(current.id);
        created = await submit(current.gameId);
        if (created.statusCode >= 300) throw new Error("重新创建演示任务失败：" + created.body);
        current = created.json<typeof current>();
      }
      if (current.status !== "succeeded") {
        const deadline = Date.now() + 31000;
        while (Date.now() < deadline) {
          const job = claimJob(db, "offline", current.id);
          if (job) {
            await runJob(db, dataDir, job, { endpoint: "" }, storage, { bypassAccountQuotas: true });
            break;
          }
          const row = db.prepare("SELECT status FROM generation_jobs WHERE id = ?").get(current.id);
          if (row?.status !== "running") break;
          await delay(500);
        }
      }
      const job = await app.inject({ method: "GET", url: "/api/jobs/" + current.id, headers: { cookie } });
      const { versionId, error } = job.json<{ versionId: string | null; error: string | null }>();
      if (!versionId) throw new Error("演示任务生成失败：" + (error ?? "未保存版本"));
      await smokePreview(app, versionId, cookie);
      verifiedExampleVersion = versionId;
      const published = await app.inject({
        method: "POST", url: "/api/versions/" + versionId + "/publish", headers: { cookie }, payload: { confirmed: true },
      });
      if (published.statusCode !== 200 || published.json().status !== "approved") {
        throw new Error("初始化演示游戏发布失败：" + published.body);
      }
    }
    await app.inject({ method: "POST", url: "/api/logout", headers: { cookie } });
  } finally {
    await app.close();
  }
}
