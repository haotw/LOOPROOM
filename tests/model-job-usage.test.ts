import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../server/app.ts";
import { openDatabase } from "../server/database.ts";
import { claimJob } from "../server/generation/worker.ts";

test("job and creator totals retain known and unknown usage across leases and enforce author scope", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "looproom-usage-"));
  const app = createApp({ dataDir, mode: "live", logger: false });
  const db = openDatabase(dataDir);
  t.after(async () => {
    await app.close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function register(email: string) {
    const result = await app.inject({
      method: "POST", url: "/api/register", payload: { email, password: "model-usage-fixture-2026" },
    });
    assert.equal(result.statusCode, 201);
    const header = result.headers["set-cookie"];
    return (Array.isArray(header) ? header[0] : header)!.split(";")[0];
  }
  async function queue(cookie: string, prompt: string) {
    const result = await app.inject({
      method: "POST", url: "/api/jobs", headers: { cookie }, payload: { prompt, assetIds: [] },
    });
    assert.equal(result.statusCode, 202);
    return result.json<{ id: string }>().id;
  }

  const owner = await register("owner-usage@example.invalid");
  const outsider = await register("outsider-usage@example.invalid");
  const id = await queue(owner, "第一个生成任务");
  const second = await queue(owner, "另一个生成任务");
  const foreign = await queue(outsider, "外部生成任务");
  const readJob = (cookie: string, jobId: string) => app.inject({ url: "/api/jobs/" + jobId, headers: { cookie } });
  const readMine = (cookie: string) => app.inject({ url: "/api/mine", headers: { cookie } });

  assert.deepEqual((await readJob(owner, id)).json().usage, {
    currency: "USD", attempts: 0, reportedAttempts: 0, pricedAttempts: 0,
    inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, estimatedCostUsd: null, breakdown: [],
  });

  const first = claimJob(db, "live", id);
  assert.ok(first);
  const usageModule = await import("../server/generation/job-usage.ts");
  const report = {
    model: "served", requestedModel: "requested", wireApi: "responses" as const,
    usage: { inputTokens: 100, outputTokens: 15, cachedInputTokens: 30 },
  };
  usageModule.recordModelAttempt(db, first, "玩法设计 Agent", "planning", report, 0.25);

  db.prepare("UPDATE generation_jobs SET lease_until = ? WHERE id = ?").run(Date.now() - 1, id);
  const resumed = claimJob(db, "live", id);
  assert.ok(resumed);
  assert.equal(resumed.attempt, first.attempt + 1);
  usageModule.recordModelAttempt(db, first, "玩法设计 Agent", "planning", report, 0.5);
  usageModule.recordModelAttempt(db, resumed, "玩法设计 Agent", "planning-retry", { ...report, usage: null }, null);
  usageModule.recordModelAttempt(db, resumed, "游戏编程 Agent", "coding", { ...report, model: "other" }, null);
  const secondClaim = claimJob(db, "live", second);
  assert.ok(secondClaim);
  usageModule.recordModelAttempt(db, secondClaim, "试玩验收 Agent", "reviewing", report, 0);
  const foreignClaim = claimJob(db, "live", foreign);
  assert.ok(foreignClaim);
  usageModule.recordModelAttempt(db, foreignClaim, "玩法设计 Agent", "planning", report, 2);

  const ownerJob = await readJob(owner, id);
  assert.equal(ownerJob.statusCode, 200);
  const usage = ownerJob.json().usage;
  assert.deepEqual({
    attempts: usage.attempts, reportedAttempts: usage.reportedAttempts, pricedAttempts: usage.pricedAttempts,
    inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedInputTokens,
    estimatedCostUsd: usage.estimatedCostUsd, currency: usage.currency,
  }, {
    attempts: 4, reportedAttempts: 3, pricedAttempts: 2,
    inputTokens: 300, outputTokens: 45, cachedInputTokens: 90,
    estimatedCostUsd: 0.75, currency: "USD",
  });
  assert.equal(usage.breakdown.length, 2);
  assert.deepEqual(usage.breakdown.find((row: { model: string }) => row.model === "served"), {
    model: "served", role: "玩法设计 Agent", attempts: 3, reportedAttempts: 2, pricedAttempts: 2,
    inputTokens: 200, outputTokens: 30, cachedInputTokens: 60, estimatedCostUsd: 0.75,
  });
  assert.equal(usage.breakdown.find((row: { model: string }) => row.model === "other").estimatedCostUsd, null);
  assert.equal(JSON.stringify(usage).includes("requested"), false);

  const ownerUsage = (await readMine(owner)).json().usage;
  assert.equal(ownerUsage.attempts, 5);
  assert.equal(ownerUsage.pricedAttempts, 3);
  assert.equal(ownerUsage.estimatedCostUsd, 0.75);
  assert.equal((await readJob(owner, second)).json().usage.estimatedCostUsd, 0);
  const outsiderUsage = (await readMine(outsider)).json().usage;
  assert.equal(outsiderUsage.attempts, 1);
  assert.equal(outsiderUsage.estimatedCostUsd, 2);
  assert.equal((await readJob(outsider, id)).statusCode, 404);
  assert.equal((await app.inject({ url: "/api/jobs/" + id })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/games" })).json().usage, undefined);
});
