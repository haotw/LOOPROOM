import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../server/app.ts";
import { openDatabase } from "../server/database.ts";
import { claimJob, runJob } from "../server/generation/worker.ts";
import { chatModelOutput, modelRequestRole, specialistModelReply, type ModelRole } from "./fixtures/model-roles.ts";

test("Create replays a spatial interaction, repairs reversed heading, and reviews the new action frames", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "looproom-interaction-review-"));
  const app = createApp({ dataDir: directory, mode: "live", logger: false });
  const db = openDatabase(directory);
  t.after(async () => {
    await app.close();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const register = await app.inject({
    method: "POST", url: "/api/register", payload: { email: "relay@example.test", password: "a-good-test-password" },
  });
  assert.equal(register.statusCode, 201);
  const headers = { cookie: String(register.headers["set-cookie"]).split(";")[0] };
  const queued = await app.inject({
    method: "POST", url: "/api/jobs", headers,
    payload: { prompt: "Turn a signal dish toward the east receiver.", assetIds: [], protocolVersion: 2 },
  });
  assert.equal(queued.statusCode, 202);
  const { id } = queued.json();
  const order: ModelRole[] = [];
  let codeCalls = 0;

  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    const role = modelRequestRole(request);
    order.push(role);
    const messages = JSON.parse(String(request.body)).messages;
    const input = messages[1].content;
    switch (role) {
      case "plan":
        return chatModelOutput({
          mechanics: "Turn the dish towards the receiver.", controls: "Right", objective: "Direct the signal.",
          assetUse: "", previewCheck: "Press Right and observe the heading.",
          interactionTests: [{ name: "Aim at east receiver", seed: 7, actions: [{ keys: ["ArrowRight"], frames: 3 }],
            checks: [{ type: "object-faces", objectId: "dish", towardId: "receiver", changes: true },
              { type: "label-equals", objectId: "receiver", text: "EAST" }] },
            { name: "Incompatible Canvas check", seed: 7, actions: [{ keys: ["ArrowRight"], frames: 1 }],
              checks: [{ type: "canvas-text-includes", text: "EAST" }] }],
        });
      case "code": {
        const context = JSON.parse(input);
        assert.deepEqual(context.plan.interactionTests?.map((test: { name: string }) => test.name), ["Aim at east receiver"]);
        const fixed = ++codeCalls === 2;
        if (fixed) {
          assert.match(context.repair.issue, /Aim at east receiver/);
          assert.match(context.repair.issue, /ArrowRight/);
          assert.ok(context.repair.previous.source);
        }
        const source = `
          let aim;
          function view() {
            const facing = aim ? ${fixed ? '{ forward: { x: 1, z: 0 } }' : '{ yaw: -Math.PI / 2 }'} : { yaw: 0 };
            return JSON.stringify({ status: "playing", sky: "#202F40", camera: { x: 0, y: 4, z: 8, yaw: 0, pitch: -0.4, fov: 65 },
              objects: [{ id: "dish", kind: "box", x: 0, y: 0, z: 0, w: 1, h: 1, d: 2, color: "#D8AD74", ...facing },
                { id: "receiver", kind: "box", x: 2, y: 0, z: 0, w: 2, h: 1, d: 1, color: "#375D7D", label: { text: "EAST", face: "front" } }] });
          }
          function init() { aim = false; return view(); }
          function tick(input) { if (input.keys.includes("ArrowRight")) aim = true; return view(); }`;
        return chatModelOutput({ title: "Signal Dish", description: "Aim the dish", instructions: "Press Right.", tags: ["Puzzle"],
          controls: [{ key: "ArrowRight", label: "Aim" }], width: 480, height: 270, source });
      }
      case "review":
        assert.deepEqual(db.prepare("SELECT count(*) AS count FROM game_versions").get()?.count, 0);
        assert.match(input[0].text, /Aim at east receiver/);
        for (const id of ["interaction-1-before", "interaction-1-after"]) {
          assert.ok(input.some((part: { text?: string }) => part.text?.includes(id)), id);
        }
        return specialistModelReply(role)!;
      default:
        return specialistModelReply(role)!;
    }
  });

  const job = claimJob(db, "live", id);
  assert.ok(job);
  await runJob(db, directory, job, { endpoint: "https://model.example.invalid/v1", model: "stub", apiKey: "fixture" });
  const result = (await app.inject({ url: "/api/jobs/" + id, headers })).json();
  assert.equal(result.status, "succeeded", result.error);
  assert.deepEqual(order.slice(4), ["code", "code", "review"]);
  assert.ok(result.versionId);
  assert.ok(result.logs.some((item: { summary?: string }) => item.summary?.includes("Incompatible Canvas check")));
});
