import assert from "node:assert/strict";
import { chatModelOutput, feel, modelRequestRole, specialistModelReply, ui, type ModelRole } from "./fixtures/model-roles.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { manifestSchema, PROTOCOL_VERSION } from "../shared/protocol.ts";
import { openDatabase } from "../server/database.ts";
import { planGame } from "../server/generation/model.ts";
import type { ModelOptions, ReferenceVideo, SourceAsset } from "../server/generation/model.ts";
import { claimJob, digest, runJob } from "../server/generation/worker.ts";
import { createLocalObjectStorage } from "../server/storage.ts";

const options: ModelOptions = {
  endpoint: "https://model.example.invalid/v1",
  apiKey: "test-fixture",
  model: "test-model",
};
const plan = {
  mechanics: "切换轨道，避开迎面而来的障碍。",
  controls: "方向键",
  objective: "抵达终点",
  assetUse: "",
  previewCheck: "左右切换轨道",
};
const code = {
  title: "轨道切换",
  description: "左右切换轨道以躲避障碍。",
  instructions: "方向键切换轨道。",
  tags: ["街机"],
  controls: [{ key: "ArrowLeft", label: "切换轨道" }],
  width: 480,
  height: 270,
  source: 'function init() { return JSON.stringify({ status: "playing", draw: [] }); } function tick() { return init(); }',
};
const video: ReferenceVideo = {
  name: "motion.webm",
  durationMs: 2500,
  frames: [{ atMs: 0, image: Buffer.from("start") }, { atMs: 1000, image: Buffer.from("middle") }],
};
const asset: SourceAsset = { id: "tile", name: "tile.webp", width: 32, height: 32, image: Buffer.from("asset") };
const idea = "保留左右切换轨道的节奏，加入新的障碍机制";

for (const wireApi of ["responses", "chat_completions"] as const) {
  test(wireApi + " receives a text brief and separately labeled chronological reference frames", async (t) => {
    let payload: any;
    t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
      payload = JSON.parse(String(request.body));
      return wireApi === "responses" ? Response.json({ output_text: JSON.stringify(plan) })
        : Response.json({ choices: [{ message: { content: JSON.stringify(plan) } }] });
    });

    assert.deepEqual(await planGame("live", { ...options, wireApi }, idea, [asset], PROTOCOL_VERSION, video), plan);
    const content = wireApi === "responses" ? payload.input[0].content.slice(0, -1) : payload.messages[1].content;
    const instructions = wireApi === "responses" ? payload.instructions : payload.messages[0].content;
    assert.match(instructions, /视频.*参考/);
    assert.match(instructions, /画面.*指令/);
    const parts = content.map((part: Record<string, any>) => part.type === "text" || part.type === "input_text"
      ? JSON.parse(part.text) : part.image_url.url ?? part.image_url);
    const imageUrl = (buffer: Buffer) => "data:image/webp;base64," + buffer.toString("base64");
    assert.deepEqual(parts, [
      {
        idea, protocolVersion: 1, assets: [{ id: "tile", name: "tile.webp", width: 32, height: 32 }],
        videoReference: { name: "motion.webm", durationMs: 2500, frameCount: 2 },
      },
      imageUrl(asset.image),
      { referenceVideoFrame: 1, atMs: 0 }, imageUrl(video.frames[0].image),
      { referenceVideoFrame: 2, atMs: 1000 }, imageUrl(video.frames[1].image),
    ]);
  });
}

test("offline planning rejects a video reference", async () => {
  await assert.rejects(planGame("offline", options, idea, [], PROTOCOL_VERSION, video), /视频.*真实模型/);
});

test("worker gives verified video frames to planning and art and keeps them outside the generated version", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "looproom-generation-video-"));
  const db = openDatabase(dataDir);
  const storage = createLocalObjectStorage(dataDir);
  t.after(async () => {
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const frame = await sharp({ create: { width: 24, height: 12, channels: 3, background: "#b64a46" } }).webp().toBuffer();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO users (id,email,name,created_at) VALUES (?,?,?,?)").run("owner", "player@example.invalid", "Player", at);
  db.prepare("INSERT INTO games (id,owner_id,created_at) VALUES (?,?,?)").run("game", "owner", at);

  for (const id of ["verified", "corrupt"]) {
    const key = "videos/owner/" + id + "/0.webp";
    await storage.write(key, frame);
    const metadata = [{ atMs: 500, key, sizeBytes: frame.byteLength, sha256: id === "verified" ? digest(frame) : "0".repeat(64) }];
    db.prepare("INSERT INTO videos (id,owner_id,name,mime,duration_ms,size_bytes,frames_json,created_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, "owner", id + ".webm", "video/webm", 1000, frame.byteLength, JSON.stringify(metadata), at);
    db.prepare("INSERT INTO generation_jobs (id,game_id,owner_id,prompt,mode,video_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, "game", "owner", idea, "live", id, at, at);
  }

  const requests: Array<{ role: ModelRole; body: Record<string, any> }> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    const role = modelRequestRole(request);
    requests.push({ role, body: JSON.parse(String(request.body)) });
    return specialistModelReply(role) ?? chatModelOutput(role === "plan" ? plan : code);
  });

  const job = claimJob(db, "live", "verified");
  assert.equal(job?.video_id, "verified");
  await runJob(db, dataDir, job!, options, storage);
  const row = db.prepare("SELECT status, version_id FROM generation_jobs WHERE id = ?").get("verified");
  assert.equal(row?.status, "succeeded");
  assert.equal(requests.length, 6);
  for (const role of ["plan", "art"] as const) {
    const content = requests.find(request => request.role === role)!.body.messages[1].content;
    assert.equal(JSON.parse(content[0].text).idea, idea);
    assert.deepEqual(JSON.parse(content[1].text), { referenceVideoFrame: 1, atMs: 500 });
    assert.equal(content[2].image_url.url, "data:image/webp;base64," + frame.toString("base64"));
  }
  const coding = JSON.parse(requests.find(({ role }) => role === "code")!.body.messages[1].content);
  assert.deepEqual(coding.plan, plan);
  assert.deepEqual(coding.assets, []);
  assert.equal(coding.videoReference, undefined);
  for (const request of requests.filter(({ role }) => role !== "plan" && role !== "art")) {
    assert.ok(!JSON.stringify(request.body).includes("data:image/webp;base64," + frame.toString("base64")));
  }
  const publishedManifest = manifestSchema.parse(JSON.parse(
    (await storage.read("games/game/versions/" + row?.version_id + "/manifest.json")).toString("utf8"),
  ));
  assert.deepEqual(publishedManifest.assets, []);

  const corrupt = claimJob(db, "live", "corrupt");
  assert.ok(corrupt);
  await runJob(db, dataDir, corrupt, options, storage);
  const rejected = db.prepare("SELECT status,error FROM generation_jobs WHERE id = ?").get("corrupt");
  assert.equal(rejected?.status, "failed");
  assert.match(String(rejected?.error), /参考视频帧.*校验失败/);
  assert.equal(requests.length, 6);

  db.prepare(`
    INSERT INTO generation_jobs (id,game_id,owner_id,prompt,mode,video_id,plan_json,specialists_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run("resumed", "game", "owner", idea, "live", "verified", JSON.stringify(plan), JSON.stringify({ feel, ui }), at, at);
  const resumed = claimJob(db, "live", "resumed");
  assert.ok(resumed);
  await runJob(db, dataDir, resumed, options, storage);
  assert.equal(db.prepare("SELECT status FROM generation_jobs WHERE id = ?").get("resumed")?.status, "succeeded");
  const resumedCalls = requests.slice(6);
  assert.deepEqual(resumedCalls.map(({ role }) => role), ["art", "code", "review"]);
  const artContent = resumedCalls[0].body.messages[1].content;
  assert.deepEqual(JSON.parse(artContent[1].text), { referenceVideoFrame: 1, atMs: 500 });
  assert.equal(artContent[2].image_url.url, "data:image/webp;base64," + frame.toString("base64"));
});
