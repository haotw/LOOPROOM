import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../server/app.ts";
import { openDatabase } from "../server/database.ts";
import { claimJob, runJob } from "../server/generation/worker.ts";
import { chatModelOutput, modelRequestRole, specialistModelReply, type ModelRole } from "./fixtures/model-roles.ts";

test("live Create runs five separate agents, joins both specialists and rechecks a QA repair", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "looproom-five-agents-"));
  const app = createApp({ dataDir: directory, mode: "live", logger: false });
  const db = openDatabase(directory);
  t.after(async () => {
    await app.close();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const register = await app.inject({
    method: "POST", url: "/api/register", payload: { email: "five@example.test", password: "a-good-test-password" },
  });
  assert.equal(register.statusCode, 201);
  const headers = { cookie: String(register.headers["set-cookie"]).split(";")[0] };
  const queued = await app.inject({
    method: "POST", url: "/api/jobs", headers, payload: { prompt: "Create a lamp controlled by the Space key.", assetIds: [] },
  });
  assert.equal(queued.statusCode, 202);
  const { id } = queued.json();
  const order: ModelRole[] = [];
  let reviews = 0;
  let planRequests = 0;
  let releaseFeel!: () => void;
  const uiStarted = new Promise<void>(resolve => { releaseFeel = resolve; });
  const source = 'function init() { return JSON.stringify({status:"playing",draw:[]}); }'
    + 'function tick(input) { return JSON.stringify({status:input.keys.includes("Space")?"won":"playing",draw:[]}); }';

  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    const role = modelRequestRole(request);
    order.push(role);
    if (role === "plan" && ++planRequests === 1) return new Response("", { status: 503 });
    const input = JSON.parse(String(request.body)).messages[1].content;
    const response = await (async () => {
      switch (role) {
        case "plan":
          return chatModelOutput({
            mechanics: "Press Space to light the lamp.", controls: "Space", objective: "Light the lamp.",
            assetUse: "", previewCheck: "Press Space once.", playtest: { seed: 17, actions: [{ keys: ["Space"], frames: 1 }], expected: "won" },
          });
        case "feel":
          await Promise.race([uiStarted, new Promise<void>((_, reject) => setTimeout(() => reject(new Error("UI design was not parallel")), 500).unref())]);
          return specialistModelReply(role)!;
        case "ui":
          releaseFeel();
          return specialistModelReply(role)!;
        case "code":
          assert.match(String(input), /"specialists".*"feel".*"ui"/s);
          if (reviews === 1) assert.match(String(input), /The lamp is absent from its initial view/);
          return chatModelOutput({ title: "Lamp", description: "A lamp", instructions: "Press Space.", tags: ["Puzzle"],
            controls: [{ key: "Space", label: "Light" }], width: 480, height: 270, source });
        case "review":
          assert.ok(input.some((part: { type: string }) => part.type === "image_url"));
          assert.match(input[0].text, /core-playtest/);
          assert.equal(db.prepare("SELECT count(*) AS count FROM game_versions").get()?.count, 0);
          if (++reviews === 1) return chatModelOutput({ verdict: "needs_repair", summary: "The first frame lacks a visible objective.", findings: [
            { severity: "blocking", issue: "The lamp is absent from its initial view", evidenceId: "initial-screen" },
          ] });
          return specialistModelReply(role)!;
      }
    })();
    return Response.json({
      ...await response.json(),
      model: "served-stub",
      usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 60 } },
    });
  });

  const job = claimJob(db, "live", id);
  assert.ok(job);
  await runJob(db, directory, job, { endpoint: "https://model.example.invalid/v1", model: "stub", apiKey: "fixture",
    pricing: new Map([["stub", { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.5, outputUsdPerMillion: 2 }]]),
  });
  const result = (await app.inject({ url: "/api/jobs/" + id, headers })).json();
  assert.equal(result.status, "succeeded", result.error);
  assert.deepEqual(order, ["plan", "plan", "feel", "ui", "code", "review", "code", "review"]);
  assert.equal(result.usage.attempts, 8);
  assert.equal(result.usage.reportedAttempts, 7);
  assert.equal(result.usage.pricedAttempts, 7);
  assert.equal(result.usage.inputTokens, 700);
  assert.equal(result.usage.outputTokens, 140);
  assert.equal(result.usage.cachedInputTokens, 420);
  assert.ok(Math.abs(result.usage.estimatedCostUsd - 0.00077) < 1e-12);
  assert.equal(result.usage.breakdown.length, 6);
  assert.deepEqual(db.prepare(
    "SELECT step, model, input_tokens FROM model_attempts WHERE job_id = ? AND role = '玩法设计 Agent' ORDER BY id",
  ).all(id).map(row => ({ ...row })), [
    { step: "planning", model: "stub", input_tokens: null },
    { step: "planning-http-retry", model: "served-stub", input_tokens: 100 },
  ]);
  assert.deepEqual(db.prepare(
    "SELECT step FROM model_attempts WHERE job_id = ? AND role = '游戏编程 Agent' ORDER BY id",
  ).all(id).map(row => row.step), ["coding", "repairing"]);
  const checkpoint = db.prepare("SELECT specialists_json FROM generation_jobs WHERE id = ?").get(id);
  assert.ok(checkpoint?.specialists_json);
  assert.equal((await app.inject({ url: "/api/versions/" + result.versionId })).statusCode, 401);
});
