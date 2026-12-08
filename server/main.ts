import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { config } from "./config.ts";
import { setupDemo } from "./generation/seed.ts";
import { createObjectStorage } from "./storage.ts";

const storage = createObjectStorage(config.dataDir);
try {
  await setupDemo(config.dataDir, storage);
} catch (error) {
  console.error("演示游戏初始化失败，重新启动可重试。", error instanceof Error ? error.message : error);
}
const webRoot = resolve("dist");
const app = await createApp({
  dataDir: config.dataDir,
  mode: config.mode,
  storage,
  webRoot: existsSync(resolve(webRoot, "index.html")) ? webRoot : undefined,
});
await app.listen({ host: config.host, port: config.port });
const worker = spawn(process.execPath, [fileURLToPath(new URL("./worker-main.ts", import.meta.url))], {
  stdio: ["ignore", "inherit", "inherit", "ipc"],
  windowsHide: true,
});

let closing = false;
async function shutdown(code: number) {
  if (closing) return;
  closing = true;
  worker.kill();
  await app.close();
  process.exitCode = code;
}
worker.once("error", error => {
  console.error(error.message);
  void shutdown(1);
});
worker.once("exit", code => {
  if (!closing) {
    console.error("生成进程已退出。");
    void shutdown(code || 1);
  }
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void shutdown(0));
console.info("回路街机 API · http://127.0.0.1:" + config.port);
