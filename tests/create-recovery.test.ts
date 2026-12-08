import assert from "node:assert/strict";
import { chatModelOutput, modelRequestRole, specialistModelReply } from "./fixtures/model-roles.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../server/app.ts";
import { openDatabase } from "../server/database.ts";
import { claimJob, runJob } from "../server/generation/worker.ts";

const plan = {
  mechanics: "按空格开启门。", controls: "空格", objective: "打开门", assetUse: "", previewCheck: "按空格",
};
const code = {
  title: "星门", description: "打开门。", instructions: "按空格。", tags: ["解谜"],
  controls: [{ key: "Space", label: "打开" }], width: 480, height: 270,
  source: `
function init() { return JSON.stringify({status: "playing", draw: []}); }
function tick(input) {
  return JSON.stringify({status: input.keys.includes("Space") ? "won" : "playing", draw: []});
}`
};
const options = { endpoint: "https://model.example.invalid/v1", model: "test-double", apiKey: "fixture", codingTimeoutMs: 60 };

async function setup(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "looproom-recovery-"));
  const app = createApp({ dataDir, mode: "live", logger: false });
  const db = openDatabase(dataDir);
  t.after(async () => {
    await app.close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function register(email: string) {
    const response = await app.inject({ method: "POST", url: "/api/register", payload: { email, password: "recovery-fixture-2026" } });
    assert.equal(response.statusCode, 201);
    const header = response.headers["set-cookie"];
    return { cookie: (Array.isArray(header) ? header[0] : header)!.split(";")[0] };
  }
  const owner = await register("owner@looproom.test");
  const created = await app.inject({
    method: "POST", url: "/api/jobs", headers: owner, payload: { prompt: "按空格开启一扇星门", assetIds: [] },
  });
  assert.equal(created.statusCode, 202);
  const { id, gameId } = created.json<{ id: string; gameId: string }>();
  const jobUrl = "/api/jobs/" + id;
  return { dataDir, app, db, owner, id, gameId, jobUrl, register };
}

test("retries coding once after a timeout and resumes the same owner's failed job", async (t) => {
  const { dataDir, app, db, owner, id, gameId, jobUrl, register } = await setup(t);
  const outsider = await register("outsider@looproom.test");
  let planningCalls = 0;
  let codingCalls = 0;
  t.mock.method(globalThis, "fetch", async (_: string, request: RequestInit) => {
    const role = modelRequestRole(request);
    const specialist = specialistModelReply(role);
    if (specialist) return specialist;
    if (role === "plan") {
      planningCalls += 1;
      return chatModelOutput(plan);
    }
    codingCalls += 1;
    if (codingCalls <= 2) await sleep(1000, undefined, { signal: request.signal ?? undefined });
    return chatModelOutput(code);
  });

  await runJob(db, dataDir, claimJob(db, "live", id)!, options);
  assert.equal(planningCalls, 1);
  assert.equal(codingCalls, 2);
  const failed = (await app.inject({ url: jobUrl, headers: owner })).json();
  assert.equal(failed.status, "failed");
  assert.equal(failed.canRetry, true);
  assert.equal(failed.plan_json, undefined);
  assert.equal((await app.inject({ method: "POST", url: jobUrl + "/retry", headers: outsider })).statusCode, 404);

  const retries = await Promise.all(Array.from({ length: 2 }, () =>
    app.inject({ method: "POST", url: jobUrl + "/retry", headers: owner })));
  const [duplicate, queued] = retries.sort((a, b) => a.statusCode - b.statusCode);
  assert.equal(queued.statusCode, 202);
  assert.deepEqual(queued.json(), { id, gameId, status: "pending" });
  assert.equal(duplicate.statusCode, 200);
  assert.deepEqual(duplicate.json(), queued.json());

  await runJob(db, dataDir, claimJob(db, "live", id)!, options);
  assert.equal(planningCalls, 1);
  assert.equal(codingCalls, 3);
  const succeeded = (await app.inject({ url: jobUrl, headers: owner })).json();
  assert.equal(succeeded.status, "succeeded");
  assert.equal(succeeded.canRetry, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM game_versions WHERE job_id = ?").get(id)?.count, 1);
  assert.equal((await app.inject({ url: "/api/versions/" + succeeded.versionId, headers: owner })).statusCode, 200);
  const completedRetry = await app.inject({ method: "POST", url: jobUrl + "/retry", headers: owner });
  assert.equal(completedRetry.statusCode, 200);
  assert.deepEqual(completedRetry.json(), { id, gameId, status: "succeeded" });
});

test("an expired worker cannot publish and its replacement reuses the saved plan", async (t) => {
  const { dataDir, app, db, owner, id, jobUrl } = await setup(t);
  let planningCalls = 0;
  let codingCalls = 0;
  t.mock.method(globalThis, "fetch", async (_: string, request: RequestInit) => {
    const role = modelRequestRole(request);
    const specialist = specialistModelReply(role);
    if (specialist) return specialist;
    if (role === "plan") {
      planningCalls += 1;
      return chatModelOutput(plan);
    }
    codingCalls += 1;
    if (codingCalls === 1) {
      db.prepare("UPDATE generation_jobs SET lease_until = ? WHERE id = ?").run(Date.now() - 1, id);
    }
    return chatModelOutput(code);
  });

  await runJob(db, dataDir, claimJob(db, "live", id)!, options);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM game_versions WHERE job_id = ?").get(id)?.count, 0);
  const replacement = claimJob(db, "live", id)!;
  assert.equal(replacement.attempt, 2);
  await runJob(db, dataDir, replacement, options);
  assert.equal(planningCalls, 1);
  assert.equal(codingCalls, 2);
  const job = (await app.inject({ url: jobUrl, headers: owner })).json();
  assert.equal(job.status, "succeeded");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM game_versions WHERE job_id = ?").get(id)?.count, 1);
});

test("a permanent provider error does not trigger a retry", async (t) => {
  const { dataDir, app, db, owner, id, jobUrl } = await setup(t);
  let codingCalls = 0;
  t.mock.method(globalThis, "fetch", async (_: string, request: RequestInit) => {
    const role = modelRequestRole(request);
    const specialist = specialistModelReply(role);
    if (specialist) return specialist;
    if (role === "plan") return chatModelOutput(plan);
    codingCalls += 1;
    return new Response(null, { status: 401 });
  });
  await runJob(db, dataDir, claimJob(db, "live", id)!, options);
  assert.equal(codingCalls, 1);
  const failed = (await app.inject({ url: jobUrl, headers: owner })).json();
  assert.equal(failed.status, "failed");
  assert.equal(failed.canRetry, false);
  assert.equal((await app.inject({ method: "POST", url: jobUrl + "/retry", headers: owner })).statusCode, 409);
});

test("a worker replacement preserves the exhausted automatic retry budget", async (t) => {
  const { dataDir, app, db, owner, id, jobUrl } = await setup(t);
  let codingCalls = 0;
  t.mock.method(globalThis, "fetch", async (_: string, request: RequestInit) => {
    const role = modelRequestRole(request);
    const specialist = specialistModelReply(role);
    if (specialist) return specialist;
    if (role === "plan") return chatModelOutput(plan);
    codingCalls += 1;
    if (codingCalls === 2) {
      db.prepare("UPDATE generation_jobs SET lease_until = ? WHERE id = ?").run(Date.now() - 1, id);
      return chatModelOutput(code);
    }
    await sleep(1000, undefined, { signal: request.signal ?? undefined });
    return chatModelOutput(code);
  });
  await runJob(db, dataDir, claimJob(db, "live", id)!, options);
  await runJob(db, dataDir, claimJob(db, "live", id)!, options);
  assert.equal(codingCalls, 3);
  const failed = (await app.inject({ url: jobUrl, headers: owner })).json();
  assert.equal(failed.status, "failed");
  assert.equal(failed.canRetry, true);
  const budget = db.prepare("SELECT coding_calls, automatic_retries FROM generation_jobs WHERE id = ?").get(id);
  assert.equal(budget?.coding_calls, 3);
  assert.equal(budget?.automatic_retries, 1);
});

test("pre-recovery jobs survive migration with an empty plan and fresh counters", async (t) => {
  const { dataDir, db, id } = await setup(t);
  for (const field of ["plan_json", "coding_calls", "automatic_retries", "manually_resumed", "retryable"]) {
    db.exec("ALTER TABLE generation_jobs DROP COLUMN " + field);
  }
  const migrated = openDatabase(dataDir);
  try {
    const row = migrated.prepare(`
      SELECT plan_json, coding_calls, automatic_retries, manually_resumed, retryable
      FROM generation_jobs WHERE id = ?
    `).get(id);
    assert.deepEqual({ ...row }, {
      plan_json: null, coding_calls: 0, automatic_retries: 0, manually_resumed: 0, retryable: 0,
    });
    assert.equal(claimJob(migrated, "live", id)?.plan_json, null);
  } finally {
    migrated.close();
  }
});
