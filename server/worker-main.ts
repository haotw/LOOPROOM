import { setTimeout as delay } from "node:timers/promises";
import { config } from "./config.ts";
import { openDatabase } from "./database.ts";
import { claimJob, runJob } from "./generation/worker.ts";
import { createObjectStorage } from "./storage.ts";

const storage = createObjectStorage(config.dataDir);
const db = openDatabase(config.dataDir);
let stopping = false;
process.on("disconnect", () => process.exit(0));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { stopping = true; });
console.info(JSON.stringify({ event: "worker_started", mode: config.mode }));

try {
  while (!stopping) {
    try {
      const job = claimJob(db, config.mode);
      if (job) {
        await runJob(db, config.dataDir, job, config.live, storage);
        continue;
      }
    } catch (error) {
      console.error(JSON.stringify({
        event: "worker_poll_failed", code: (error as { code?: string }).code ?? "UNKNOWN",
      }));
    }
    await delay(450);
  }
} finally {
  db.close();
}
