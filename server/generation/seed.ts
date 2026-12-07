import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../app.ts";
import { openDatabase } from "../database.ts";
import { claimJob, runJob } from "./worker.ts";

const examples = [
  { title: "伏流工坊", requestId: "459d5f08-5d31-42c8-88de-5402fbf64001" },
  { title: "深空邮差", requestId: "459d5f08-5d31-42c8-88de-5402fbf64002" },
  { title: "回声开关", requestId: "459d5f08-5d31-42c8-88de-5402fbf64003" },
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

export async function setupDemo(dataDir: string) {
  const db = openDatabase(dataDir);
  const count = db.prepare(`
    SELECT COUNT(*) AS count
    FROM generation_jobs
    JOIN users ON users.id = generation_jobs.owner_id
    JOIN games ON games.id = generation_jobs.game_id
    WHERE users.email = ? AND generation_jobs.request_id IN (?, ?, ?)
      AND games.published_version_id = generation_jobs.version_id
  `).get(email, ...examples.map(example => example.requestId)) as { count: number };

  if (count.count === examples.length) {
    db.close();
    return;
  }

  const app = createApp({ dataDir, mode: "offline", logger: false });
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
        payload: { prompt: "参加演示：" + example.title, assetIds: [], requestId: example.requestId, gameId },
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
            await runJob(db, dataDir, job, { endpoint: "" });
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
      const published = await app.inject({
        method: "POST", url: "/api/versions/" + versionId + "/publish", headers: { cookie }, payload: { confirmed: true },
      });
      if (published.statusCode >= 300) throw new Error("初始化演示游戏发布失败：" + published.body);
    }
    await app.inject({ method: "POST", url: "/api/logout", headers: { cookie } });
  } finally {
    db.close();
    await app.close();
  }
}
