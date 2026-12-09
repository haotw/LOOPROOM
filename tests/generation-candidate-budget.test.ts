import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../server/app.ts";
import { openDatabase } from "../server/database.ts";
import { claimJob, runJob } from "../server/generation/worker.ts";
import { chatModelOutput, modelRequestRole, specialistModelReply } from "./fixtures/model-roles.ts";

const options = { endpoint: "https://model.example.invalid/v1", model: "stub", apiKey: "fixture", codingTimeoutMs: 500 };
const initialIssue = "The beacon cannot be seen in its starting position.";
const finalIssue = "The beacon still blends into the starting scene.";

for (const scenario of [
  { name: "accepts the third candidate after a protocol failure and a visual review blocker", accepts: true, transient: false },
  { name: "reports the last blocker after three candidates fail", accepts: false, transient: false },
  { name: "the transient retry uses the same three-call coding budget", accepts: false, transient: true },
]) {
  test(scenario.name, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), "looproom-candidate-budget-"));
    const app = createApp({ dataDir, mode: "live", logger: false });
    const db = openDatabase(dataDir);
    t.after(async () => {
      await app.close();
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    const login = await app.inject({
      method: "POST", url: "/api/register", payload: { email: "repair@example.test", password: "a-good-test-password" },
    });
    assert.equal(login.statusCode, 201);
    const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
    const queued = await app.inject({
      method: "POST", url: "/api/jobs", headers,
      payload: { prompt: "A beacon in a signal room", assetIds: [], protocolVersion: 2 },
    });
    assert.equal(queued.statusCode, 202);
    const { id } = queued.json();
    const sources: string[] = [];
    const repairRequests: { issue: string; previous: { source: string } }[] = [];
    let codingCalls = 0;
    let reviewCalls = 0;
    t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
      const role = modelRequestRole(request);
      switch (role) {
        case "plan":
          return chatModelOutput({
            mechanics: "Find the beacon.", controls: "Arrow keys", objective: "See the beacon.",
            assetUse: "", previewCheck: "Check the initial frame.",
          });
        case "code": {
          const context = JSON.parse(JSON.parse(String(request.body)).messages[1].content);
          codingCalls += 1;
          if (scenario.transient && codingCalls === 1) await sleep(10_000, undefined, { signal: request.signal ?? undefined });
          if (context.repair) repairRequests.push(context.repair);
          const candidate = sources.length + 1;
          const source = `
            function view() {
              return JSON.stringify({ status: "playing", sky: "#202F40",
                camera: { x: 0, y: 4, z: 8, yaw: 0, pitch: -0.4, fov: 65 },
                hud: { objective: "Find the beacon", flash: ${candidate === 1 ? '"invalid text"' : "false"} },
                objects: [{ id: "beacon", kind: "box", x: ${candidate - 2}, y: 0, z: 0,
                  w: 1, h: 1, d: 1, color: ${JSON.stringify(candidate === 3 ? "#E9BA56" : "#202F40")} }] });
            }
            function init() { return view(); }
            function tick() { return view(); }`;
          sources.push(source);
          return chatModelOutput({
            title: "Beacon Candidate " + candidate, description: "Find a beacon.", instructions: "Use arrow keys.",
            tags: ["Puzzle"], controls: [], width: 480, height: 270, source,
          });
        }
        case "review": {
          reviewCalls += 1;
          assert.equal(db.prepare("SELECT count(*) AS count FROM game_versions").get()?.count, 0);
          if (reviewCalls === 2 && scenario.accepts) return specialistModelReply(role)!;
          return chatModelOutput({
            verdict: "needs_repair", summary: "The initial screen hides the objective.",
            findings: [{
              severity: "blocking", evidenceId: "initial-screen",
              issue: reviewCalls === 1 ? initialIssue : finalIssue,
            }],
          });
        }
        default:
          return specialistModelReply(role)!;
      }
    });

    const job = claimJob(db, "live", id);
    assert.ok(job);
    await runJob(db, dataDir, job, options);
    const result = (await app.inject({ url: "/api/jobs/" + id, headers })).json();
    assert.equal(result.status, scenario.accepts ? "succeeded" : "failed", result.error);
    assert.equal(codingCalls, 3);
    assert.equal(reviewCalls, scenario.transient ? 1 : 2);
    const budget = db.prepare("SELECT coding_calls, automatic_retries FROM generation_jobs WHERE id = ?").get(id);
    assert.equal(budget?.coding_calls, 3);
    assert.equal(budget?.automatic_retries, scenario.transient ? 1 : 0);
    assert.match(repairRequests[0].issue, /hud\.flash/);
    assert.equal(repairRequests[0].previous.source, sources[0]);
    if (scenario.transient) {
      assert.equal(repairRequests.length, 1);
      assert.ok(result.error.includes(initialIssue), result.error);
    } else {
      assert.equal(repairRequests.length, 2);
      assert.ok(repairRequests[1].issue.includes(initialIssue));
      assert.equal(repairRequests[1].previous.source, sources[1]);
      assert.notEqual(sources[1], sources[2]);
      if (!scenario.accepts) assert.ok(result.error.includes(finalIssue), result.error);
    }
    assert.equal(db.prepare("SELECT count(*) AS count FROM game_versions WHERE job_id = ?").get(id)?.count, scenario.accepts ? 1 : 0);
    if (scenario.accepts) {
      assert.ok(result.versionId);
      const artifact = await app.inject({ url: "/api/objects/" + result.versionId + "/game.js", headers });
      assert.equal(artifact.body, sources[2]);
    } else {
      assert.equal(result.versionId, null);
      assert.equal(result.canRetry, false);
    }
  });
}
