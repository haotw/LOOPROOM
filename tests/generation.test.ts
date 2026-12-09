import assert from "node:assert/strict";
import { chatModelOutput, modelRequestRole, specialistModelReply, type ModelRole } from "./fixtures/model-roles.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { createApp } from "../server/app.ts";
import { openDatabase } from "../server/database.ts";
import { claimJob, digest, runJob } from "../server/generation/worker.ts";
import { manifestSchema } from "../shared/protocol.ts";
import { createGameRuntime } from "../shared/runtime.ts";

test("model role outputs flow through upload, validator, private preview, publish and guest execution", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "looproom-generation-"));
  const app = createApp({ dataDir: directory, mode: "live", logger: false, moderateContent: async () => ({ status: 'approved', reason: '测试审核通过' }) });
  const db = openDatabase(directory);
  t.after(async () => {
    await app.close();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const registered = await app.inject({
    method: "POST", url: "/api/register", payload: { email: "tester@looproom.test", password: "world-design-2026" },
  });
  assert.equal(registered.statusCode, 201);
  const cookieHeader = registered.headers["set-cookie"];
  const cookie = (Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader)!.split(";")[0];
  const image = await sharp({ create: { width: 24, height: 24, channels: 3, background: "#85db8b" } }).png().toBuffer();
  const uploaded = await app.inject({
    method: "POST", url: "/api/assets", headers: { cookie },
    payload: { name: "portal.png", mime: "image/png", data: image.toString("base64") },
  });
  assert.equal(uploaded.statusCode, 201);
  const assetId = uploaded.json<{ id: string }>().id;
  const rendered = JSON.stringify({ op: "image", assetId, x: 22, y: 30, w: 80, h: 80 });
  const source = `
let charges = 0;
let down = false;
function frame() {
  return JSON.stringify({status: charges === 2 ? "won" : "playing", draw: [${rendered}]});
}
function init() { charges = 0; down = false; return frame(); }
function tick({keys}) {
  const pressed = keys.includes("Space");
  if (pressed && !down) charges += 1;
  down = pressed;
  return frame();
}
`;
  const requests: ModelRole[] = [];
  let codingCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://model.example.invalid/v1/chat/completions");
    const role = modelRequestRole(options);
    requests.push(role);
    const specialist = specialistModelReply(role);
    if (specialist) return specialist;
    const message = JSON.parse(String(options.body)).messages;
    if (role === "plan") {
      assert.equal(message[1].content[1].type, "image_url");
      return chatModelOutput({
        mechanics: "分别两次按下空格，释放两次独立脉冲。",
        controls: "空格", objective: "激活传送门", assetUse: "绘制上传图片", previewCheck: "按两次空格",
        playtest: { seed: 17, actions: [{ keys: ["Space"], frames: 2 }, { keys: [], frames: 1 }, { keys: ["Space"], frames: 1 }], expected: "won" },
      });
    }

    assert.equal(role, "code");
    codingCalls += 1;
    assert.match(message[1].content, /两次/);
    if (codingCalls === 2) assert.match(message[1].content, /Playtest expected won but was still playing/);
    return chatModelOutput({
      title: "脉冲门", description: "释放两次独立脉冲。", instructions: "按两次空格。",
      tags: ["解谜"], controls: [{ key: "Space", label: "脉冲" }], width: 480, height: 270,
      source: codingCalls === 1 ? source.replace("charges === 2", "charges === 3") : source,
    });
  });

  const queued = await app.inject({
    method: "POST", url: "/api/jobs", headers: { cookie },
    payload: { prompt: "分别两次按空格后开启传送门，长按只能触发一次。", assetIds: [assetId] },
  });
  assert.equal(queued.statusCode, 202);
  const { id, gameId } = queued.json<{ id: string; gameId: string }>();
  const original = claimJob(db, "live", id)!;
  assert.equal(original.attempt, 1);
  db.prepare("UPDATE generation_jobs SET lease_until = ? WHERE id = ?").run(Date.now() - 1, id);
  const active = claimJob(db, "live", id)!;
  assert.equal(active.attempt, 2);
  await runJob(db, directory, original, { endpoint: "" });
  assert.equal(db.prepare("SELECT status FROM generation_jobs WHERE id = ?").get(id)?.status, "running");

  await runJob(db, directory, active, {
    endpoint: "https://model.example.invalid/v1", model: "test-double", apiKey: "fixture",
  });
  assert.equal(requests.length, 7);
  assert.equal(requests[0], "plan");
  assert.deepEqual(requests.slice(1, 4).sort(), ["art", "feel", "ui"]);
  assert.deepEqual(requests.slice(4), ["code", "code", "review"]);

  const job = await app.inject({ url: "/api/jobs/" + id, headers: { cookie } });
  const completed = job.json<{ status: string; versionId: string; logs: Array<{ role: string }> }>();
  assert.equal(completed.status, "succeeded");
  assert.ok(completed.logs.some(log => log.role === "玩法设计 Agent"));
  assert.ok(completed.logs.some(log => log.role === "游戏编程 Agent"));

  const draft = await app.inject({ url: "/api/versions/" + completed.versionId, headers: { cookie } });
  const { manifestUrl, manifestSha256 } = draft.json<{ manifestUrl: string; manifestSha256: string }>();
  assert.equal((await app.inject({ url: manifestUrl })).statusCode, 404);

  const published = await app.inject({
    method: "POST", url: "/api/versions/" + completed.versionId + "/publish", headers: { cookie },
    payload: { confirmed: true },
  });
  assert.equal(published.statusCode, 200);
  assert.equal((await app.inject({ url: "/api/games/" + gameId })).statusCode, 200);
  const manifestReply = await app.inject({ url: manifestUrl });
  assert.equal(manifestReply.statusCode, 200);
  assert.equal(digest(manifestReply.body), manifestSha256);
  const manifest = manifestSchema.parse(manifestReply.json());
  assert.equal(manifest.protocolVersion, 1);
  const prefix = manifestUrl.slice(0, -"manifest.json".length);
  const entry = await app.inject({ url: prefix + manifest.entry.path });
  const sprite = await app.inject({ url: prefix + manifest.assets[0].path });
  assert.equal(digest(entry.body), manifest.entry.sha256);
  assert.equal(digest(sprite.rawPayload), manifest.assets[0].sha256);

  const runtime = await createGameRuntime(entry.body, manifest);
  try {
    assert.equal(runtime.init(17).draw[0].op, "image");
    assert.equal(runtime.tick(["Space"]).status, "playing");
    assert.equal(runtime.tick(["Space"]).status, "playing");
    runtime.tick([]);
    assert.equal(runtime.tick(["Space"]).status, "won");
  } finally {
    runtime.dispose();
  }
});
