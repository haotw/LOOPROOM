import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StatementSync } from "node:sqlite";
import { createApp } from "../server/app.ts";
import { openDatabase } from "../server/database.ts";
import { completeModelAttempt, startModelAttempt } from "../server/generation/job-usage.ts";
import { claimJob, runJob } from "../server/generation/worker.ts";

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
  const report = {
    model: "served", requestedModel: "requested", wireApi: "responses" as const,
    usage: { inputTokens: 100, outputTokens: 15, cachedInputTokens: 30 },
  };
  const request = { ...report, model: report.requestedModel, usage: null };
  const firstId = startModelAttempt(db, first, "玩法设计 Agent", "planning", request);
  const lateId = startModelAttempt(db, first, "玩法设计 Agent", "planning", request);
  completeModelAttempt(db, firstId, report, 0.25);

  db.prepare("UPDATE generation_jobs SET lease_until = ? WHERE id = ?").run(Date.now() - 1, id);
  const resumed = claimJob(db, "live", id);
  assert.ok(resumed);
  assert.equal(resumed.attempt, first.attempt + 1);
  completeModelAttempt(db, lateId, report, 0.5);
  startModelAttempt(db, resumed, "玩法设计 Agent", "planning-retry", { ...request, model: "served" });
  const compileId = startModelAttempt(db, resumed, "游戏编程 Agent", "coding", request);
  completeModelAttempt(db, compileId, { ...report, model: "other" }, null);
  const secondClaim = claimJob(db, "live", second);
  assert.ok(secondClaim);
  completeModelAttempt(db, startModelAttempt(db, secondClaim, "试玩验收 Agent", "reviewing", request), report, 0);
  const foreignClaim = claimJob(db, "live", foreign);
  assert.ok(foreignClaim);
  completeModelAttempt(db, startModelAttempt(db, foreignClaim, "玩法设计 Agent", "planning", request), report, 2);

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

test("Worker reserves a usage row before fetch and completes that same row even when planning fails", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "looproom-pending-usage-"));
  const app = createApp({ dataDir, mode: "live", logger: false });
  const db = openDatabase(dataDir);
  t.after(async () => {
    await app.close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const registration = await app.inject({
    method: "POST", url: "/api/register",
    payload: { email: "worker-usage@example.invalid", password: "model-usage-fixture-2026" },
  });
  assert.equal(registration.statusCode, 201);
  const header = registration.headers["set-cookie"];
  const cookie = (Array.isArray(header) ? header[0] : header)!.split(";")[0];
  const queued = await app.inject({
    method: "POST", url: "/api/jobs", headers: { cookie }, payload: { prompt: "短试玩游戏", assetIds: [] },
  });
  assert.equal(queued.statusCode, 202);
  const { id } = queued.json<{ id: string }>();
  const readUsage = async () => (await app.inject({ url: "/api/jobs/" + id, headers: { cookie } })).json();
  let pendingUsage: Awaited<ReturnType<typeof readUsage>> | undefined;
  let pendingRow: ReturnType<StatementSync["get"]>;
  t.mock.method(globalThis, "fetch", async () => {
    pendingRow = db.prepare("SELECT id,model FROM model_attempts WHERE job_id = ?").get(id);
    pendingUsage = await readUsage();
    return Response.json({
      model: "served-model",
      usage: { prompt_tokens: 12, completion_tokens: 6 },
      choices: [{ message: { content: "{}" } }],
    });
  });

  const job = claimJob(db, "live", id);
  assert.ok(job);
  const completedModels: string[] = [];
  let externalStarts = 0;
  let externalCompletions = 0;
  await runJob(db, dataDir, job, {
    endpoint: "https://model.example.invalid/v1", model: "requested-model", apiKey: "fixture",
    onModelAttemptStart() {
      externalStarts++;
      return () => { externalCompletions++; };
    },
    onModelAttempt(report) { completedModels.push(report.model); },
  });

  assert.ok(pendingRow?.id);
  assert.equal(pendingRow.model, "requested-model");
  assert.equal(pendingUsage?.usage.attempts, 1);
  assert.equal(pendingUsage?.usage.reportedAttempts, 0);
  const completed = await readUsage();
  assert.equal(completed.status, "failed");
  assert.equal(completed.usage.attempts, 1);
  assert.equal(completed.usage.reportedAttempts, 1);
  assert.equal(completed.usage.inputTokens, 12);
  assert.equal(completed.usage.outputTokens, 6);
  const rows = db.prepare("SELECT id,model FROM model_attempts WHERE job_id = ?").all(id);
  assert.deepEqual(rows.map(row => ({ ...row })), [{ id: pendingRow.id, model: "served-model" }]);
  assert.deepEqual(completedModels, ["served-model"]);
  assert.equal(externalStarts, 1);
  assert.equal(externalCompletions, 1);
});
