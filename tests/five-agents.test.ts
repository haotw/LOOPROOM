import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../server/app.ts";
import { openDatabase } from "../server/database.ts";
import type { JobUsage } from "../server/generation/job-usage.ts";
import { claimJob, runJob } from "../server/generation/worker.ts";
import { createGameRuntime } from "../shared/runtime.ts";
import { manifestSchema } from "../shared/protocol.ts";
import { art, chatModelOutput, modelRequestRole, specialistModelReply, type ModelRole } from "./fixtures/model-roles.ts";

test("live Create joins three parallel specialists and carries art through coding, repair, review and play", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "looproom-six-agents-"));
  const app = createApp({ dataDir: directory, mode: "live", logger: false });
  const db = openDatabase(directory);
  t.after(async () => {
    await app.close();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const register = await app.inject({
    method: "POST", url: "/api/register", payload: { email: "six@example.test", password: "a-good-test-password" },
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
  let startUi!: () => void;
  let startArt!: () => void;
  const uiStarted = new Promise<void>(resolve => { startUi = resolve; });
  const artStarted = new Promise<void>(resolve => { startArt = resolve; });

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
          await Promise.race([Promise.all([uiStarted, artStarted]),
            new Promise<void>((_, reject) => setTimeout(() => reject(new Error("UI and art design did not run in parallel")), 500).unref())]);
          return specialistModelReply(role)!;
        case "ui":
          startUi();
          return specialistModelReply(role)!;
        case "art":
          startArt();
          return specialistModelReply(role)!;
        case "code": {
          const context = JSON.parse(input);
          assert.deepEqual(Object.keys(context.specialists).sort(), ["art", "feel", "ui"]);
          assert.deepEqual(context.specialists.art, art);
          if (reviews === 1) assert.match(String(input), /The lamp is absent from its initial view/);
          const palette = JSON.stringify(context.specialists.art.palette);
          const drawLamp = reviews === 1;
          const source = `
            const colors = ${palette};
            function frame(lit) {
              const draw = [{op: "rect", x: 0, y: 0, w: 480, h: 270, color: colors.background}];
              if (${drawLamp} || lit) draw.push({op: "circle", x: 240, y: 135, r: 18, color: lit ? colors.accent : colors.primary});
              return JSON.stringify({status: lit ? "won" : "playing", draw});
            }
            function init() { return frame(false); }
            function tick(input) { return frame(input.keys.includes("Space")); }
          `;
          return chatModelOutput({ title: "Lamp", description: "A lamp", instructions: "Press Space.", tags: ["Puzzle"],
            controls: [{ key: "Space", label: "Light" }], width: 480, height: 270, source });
        }
        case "review":
          assert.ok(input.some((part: { type: string }) => part.type === "image_url"));
          assert.deepEqual(JSON.parse(input[0].text).specialists.art, art);
          assert.match(input[0].text, /core-playtest/);
          assert.equal(db.prepare("SELECT count(*) AS count FROM game_versions").get()?.count, 0);
          if (++reviews === 1) return chatModelOutput({ verdict: "needs_repair", summary: "The first frame lacks a visible objective.", findings: [
            { severity: "blocking", issue: "The lamp is absent from its initial view", evidenceId: "initial-screen" },
          ] });
          return specialistModelReply(role)!;
      }
    })();
    return Response.json({ ...await response.json(), model: "served-stub",
      usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 60 } },
    });
  });

  const job = claimJob(db, "live", id);
  assert.ok(job);
  await runJob(db, directory, job, { endpoint: "https://model.example.invalid/v1", model: "stub", apiKey: "fixture",
    pricing: new Map([["stub", { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.5, outputUsdPerMillion: 2 }]]),
  });
  const result = (await app.inject({ url: "/api/jobs/" + id, headers })).json();
  assert.equal(order[0], "plan");
  assert.equal(order[1], "plan");
  assert.deepEqual(order.slice(2, 5).sort(), ["art", "feel", "ui"]);
  assert.equal(result.status, "succeeded", result.error);
  assert.deepEqual(order.slice(5), ["code", "review", "code", "review"]);
  const usage: JobUsage = result.usage;
  assert.equal(usage.attempts, 9);
  assert.equal(usage.reportedAttempts, 8);
  assert.equal(usage.pricedAttempts, 8);
  assert.equal(usage.inputTokens, 800);
  assert.equal(usage.outputTokens, 160);
  assert.equal(usage.cachedInputTokens, 480);
  assert.ok(usage.estimatedCostUsd !== null);
  assert.ok(Math.abs(usage.estimatedCostUsd - 0.00088) < 1e-12);
  assert.equal(usage.breakdown.length, 7);
  const servedUsage = usage.breakdown.filter(row => row.model === "served-stub");
  assert.equal(servedUsage.length, 6);
  assert.ok(servedUsage.some(row => row.role === "游戏美术 Agent" && row.pricedAttempts === 1));
  const failedPlanningUsage = usage.breakdown.find(row => row.model === "stub");
  assert.equal(failedPlanningUsage?.role, "玩法设计 Agent");
  assert.equal(failedPlanningUsage?.attempts, 1);
  assert.equal(failedPlanningUsage?.reportedAttempts, 0);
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
  assert.deepEqual(JSON.parse(String(checkpoint?.specialists_json)).art, art);
  assert.ok(result.logs.some((log: { role: string; step: string; status: string }) =>
    log.role === "游戏美术 Agent" && log.step === "designing-art" && log.status === "succeeded"));
  assert.equal((await app.inject({ url: "/api/versions/" + result.versionId })).statusCode, 401);
  const draft = (await app.inject({ url: "/api/versions/" + result.versionId, headers })).json();
  const manifest = manifestSchema.parse((await app.inject({ url: draft.manifestUrl, headers })).json());
  const entry = await app.inject({ url: draft.manifestUrl.replace(/manifest\.json$/, manifest.entry.path), headers });
  assert.equal(entry.statusCode, 200);
  const runtime = await createGameRuntime(entry.body, manifest);
  try {
    const initial = runtime.init(17);
    const activated = runtime.tick(["Space"]);
    assert.ok("draw" in initial && "draw" in activated);
    assert.deepEqual(initial.draw, [
      { op: "rect", x: 0, y: 0, w: 480, h: 270, color: art.palette.background },
      { op: "circle", x: 240, y: 135, r: 18, color: art.palette.primary },
    ]);
    assert.equal(activated.status, "won");
    assert.deepEqual(activated.draw[1], { op: "circle", x: 240, y: 135, r: 18, color: art.palette.accent });
  } finally {
    runtime.dispose();
  }
});
