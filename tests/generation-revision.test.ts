import assert from "node:assert/strict";
import { chatModelOutput, modelRequestRole, specialistModelReply, type ModelRole } from "./fixtures/model-roles.ts";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { createApp } from "../server/app.ts";
import { openDatabase } from "../server/database.ts";
import { claimJob, runJob } from "../server/generation/worker.ts";
import { createLocalObjectStorage } from "../server/storage.ts";
import { createGameRuntime } from "../shared/runtime.ts";
import { codeGame, planGame } from "../server/generation/model.ts";
import type { ModelOptions, RevisionContext } from "../server/generation/model.ts";
import { manifestSchema, PROTOCOL_VERSION } from "../shared/protocol.ts";

const options: ModelOptions = {
  endpoint: "https://model.example.invalid/v1",
  apiKey: "test-fixture",
  model: "test-model",
};
const plan = {
  mechanics: "启用双脉冲，保留现有发光反馈。",
  controls: "空格",
  objective: "开启传送门",
  assetUse: "沿用现有素材",
  previewCheck: "按两次空格",
};
const code = {
  title: "发光脉冲",
  description: "发射脉冲。",
  instructions: "按空格触发。",
  tags: ["街机"],
  controls: [{ key: "Space" as const, label: "脉冲" }],
  width: 480,
  height: 270,
  source: 'function init() { return JSON.stringify({ status: "playing", draw: [] }); } function tick() { return init(); }',
};
const revision: RevisionContext = {
  baseVersionId: "version-b",
  feedback: "添加第二次脉冲，保留发光反馈。",
  title: "发光脉冲",
  description: "发射脉冲。",
  instructions: "按空格触发。",
  source: "// immutable-base-source\n" + code.source,
};
const idea = "做一个以脉冲为核心的小游戏";

test("planning receives the revision brief and coding starts from the exact base source", async (t) => {
  const messages: { content: string | { type: string; text: string }[] }[][] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    messages.push(JSON.parse(String(request.body)).messages);
    return Response.json({ choices: [{ message: { content: JSON.stringify(messages.length === 1 ? plan : code) } }] });
  });

  assert.deepEqual(await planGame("live", options, idea, [], PROTOCOL_VERSION, undefined, revision), plan);
  assert.deepEqual(await codeGame("live", options, idea, [], plan, undefined, PROTOCOL_VERSION, revision), code);
  assert.deepEqual(await codeGame("live", options, idea, [], plan, { issue: "第二次脉冲检查失败。", previous: code }, PROTOCOL_VERSION, revision), code);
  const { source, ...brief } = revision;
  const planner = JSON.parse((messages[0][1].content as { text: string }[])[0].text);
  assert.deepEqual(planner.revision, brief);
  assert.doesNotMatch(JSON.stringify(messages[0]), /immutable-base-source/);
  const coder = JSON.parse(messages[1][1].content as string);
  assert.deepEqual(coder.revision, revision);
  const repair = JSON.parse(messages[2][1].content as string);
  assert.deepEqual(repair.revision, brief);
  assert.equal(repair.repair.previous.source, code.source);
  assert.notEqual(source, code.source);
});

test("revision executes from the selected older version while retaining its playable assets", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "looproom-revision-"));
  const app = createApp({ dataDir: directory, mode: "live", logger: false, moderateContent: async () => ({ status: 'approved', reason: '测试审核通过' }) });
  const db = openDatabase(directory);
  const storage = createLocalObjectStorage(directory);
  t.after(async () => {
    await app.close();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const registered = await app.inject({
    method: "POST", url: "/api/register", payload: { email: "revision@example.invalid", password: "revision-fixture-2026" },
  });
  assert.equal(registered.statusCode, 201);
  const header = registered.headers["set-cookie"];
  const cookie = (Array.isArray(header) ? header[0] : header)!.split(";")[0];
  const image = await sharp({ create: { width: 24, height: 24, channels: 3, background: "#85db8b" } }).png().toBuffer();
  const uploaded = await app.inject({
    method: "POST", url: "/api/assets", headers: { cookie },
    payload: { name: "portal.png", mime: "image/png", data: image.toString("base64") },
  });
  assert.equal(uploaded.statusCode, 201);
  const assetId = uploaded.json<{ id: string }>().id;
  const frame = JSON.stringify({ status: "playing", draw: [{ op: "image", assetId, x: 22, y: 30, w: 80, h: 80 }] });
  const baseSource = "// selected older version\nfunction init() { return " + JSON.stringify(frame) + "; } function tick() { return init(); }";
  const newerSource = "// unrelated newer version\n" + code.source;
  const revisedSource = baseSource.replace("function tick() { return init(); }", 'function tick({keys}) { const f=JSON.parse(init()); if (keys.includes("Space")) f.status="won"; return JSON.stringify(f); }');
  const feedback = "让空格完成本关，保留已有图片。";
  type Message = { content: string | { type: string; text: string }[] };
  const requests: { role: ModelRole; messages: Message[] }[] = [];
  let initialCodeCalls = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    const role = modelRequestRole(request);
    const messages: Message[] = JSON.parse(String(request.body)).messages;
    requests.push({ role, messages });
    const specialist = specialistModelReply(role);
    if (specialist) return specialist;
    if (role === "plan") {
      const { revision } = JSON.parse((messages[1].content as { text: string }[])[0].text);
      return chatModelOutput(revision
        ? { ...plan, playtest: { seed: 1, actions: [{ keys: ["Space"], frames: 1 }], expected: "won" } }
        : plan);
    }

    assert.equal(role, "code");
    const { repair, revision } = JSON.parse(messages[1].content as string);
    if (revision) return chatModelOutput({ ...code, title: "原发光脉冲", source: repair ? revisedSource : baseSource });
    initialCodeCalls += 1;
    return chatModelOutput(initialCodeCalls === 1
      ? { ...code, title: "原发光脉冲", source: baseSource }
      : { ...code, title: "独立新稿", source: newerSource });
  });

  async function generate(id: string) {
    const job = claimJob(db, "live", id);
    assert.ok(job);
    await runJob(db, directory, job, options, storage);
    const status = await app.inject({ url: "/api/jobs/" + id, headers: { cookie } });
    const complete = status.json<{ status: string; versionId: string; error?: string }>();
    assert.equal(complete.status, "succeeded", complete.error);
    return complete.versionId;
  }

  async function artifact(version: string) {
    const response = await app.inject({ url: "/api/versions/" + version, headers: { cookie } });
    assert.equal(response.statusCode, 200);
    const { manifestUrl } = response.json<{ manifestUrl: string }>();
    const file = await app.inject({ url: manifestUrl, headers: { cookie } });
    assert.equal(file.statusCode, 200);
    return { manifestUrl, manifest: manifestSchema.parse(file.json()) };
  }

  const first = await app.inject({ method: "POST", url: "/api/jobs", headers: { cookie }, payload: { prompt: idea, assetIds: [assetId] } });
  assert.equal(first.statusCode, 202);
  const { id: firstJobId, gameId } = first.json<{ id: string; gameId: string }>();
  const selectedVersion = await generate(firstJobId);
  const published = await app.inject({
    method: "POST", url: "/api/versions/" + selectedVersion + "/publish", headers: { cookie }, payload: { confirmed: true },
  });
  assert.equal(published.statusCode, 200);
  const second = await app.inject({
    method: "POST", url: "/api/jobs", headers: { cookie }, payload: { prompt: "另外做一份新草稿", assetIds: [], gameId },
  });
  assert.equal(second.statusCode, 202);
  const newerVersion = await generate(second.json<{ id: string }>().id);

  async function enqueueRevision() {
    const response = await app.inject({
      method: "POST", url: "/api/versions/" + selectedVersion + "/revisions", headers: { cookie }, payload: { feedback },
    });
    assert.equal(response.statusCode, 202);
    return response.json<{ id: string }>().id;
  }

  const revisedVersion = await generate(await enqueueRevision());
  assert.notEqual(revisedVersion, selectedVersion);
  assert.notEqual(revisedVersion, newerVersion);
  assert.equal(requests.length, 19);
  const planning = requests.filter(({ role }) => role === "plan");
  const coding = requests.filter(({ role }) => role === "code");
  const revisionPlan = JSON.parse((planning[2].messages[1].content as { text: string }[])[0].text);
  assert.equal(revisionPlan.revision.baseVersionId, selectedVersion);
  assert.equal(revisionPlan.revision.feedback, feedback);
  assert.equal(revisionPlan.revision.source, undefined);
  const revisionCode = JSON.parse(coding[2].messages[1].content as string);
  assert.equal(revisionCode.revision.source, baseSource);
  assert.equal(revisionCode.revision.title, "原发光脉冲");
  assert.deepEqual(revisionCode.revision.canvas, { width: 480, height: 270 });
  assert.deepEqual(revisionCode.revision.controls, [{ key: "Space", label: "脉冲" }]);
  assert.deepEqual(revisionCode.assets.map((item: { id: string }) => item.id), [assetId]);
  const repair = JSON.parse(coding[3].messages[1].content as string);
  assert.equal(repair.revision.baseVersionId, selectedVersion);
  assert.match(repair.repair.issue, /Playtest expected won/);
  assert.equal(repair.revision.source, undefined);
  assert.equal(repair.repair.previous.source, baseSource);

  const [selectedArtifact, revisedArtifact] = await Promise.all([artifact(selectedVersion), artifact(revisedVersion)]);
  assert.deepEqual(revisedArtifact.manifest.assets, selectedArtifact.manifest.assets);
  assert.deepEqual(revisedArtifact.manifest.cover, selectedArtifact.manifest.cover);
  assert.equal((await app.inject({ url: revisedArtifact.manifestUrl })).statusCode, 404);
  assert.equal((await app.inject({ url: "/api/games/" + gameId })).json().versionId, selectedVersion);
  const selectedEntry = "games/" + gameId + "/versions/" + selectedVersion + "/game.js";
  const revisedEntry = "games/" + gameId + "/versions/" + revisedVersion + "/game.js";
  assert.equal((await storage.read(selectedEntry)).toString("utf8"), baseSource);
  assert.equal((await storage.read(revisedEntry)).toString("utf8"), revisedSource);
  const game = await createGameRuntime(revisedSource, revisedArtifact.manifest);
  try {
    assert.equal(game.init(1).status, "playing");
    assert.equal(game.tick(["Space"]).status, "won");
  } finally {
    game.dispose();
  }

  await storage.remove(selectedEntry);
  await storage.write(selectedEntry, Buffer.from("inconsistent bytes"));
  const bad = claimJob(db, "live", await enqueueRevision());
  assert.ok(bad);
  await runJob(db, directory, bad, options, storage);
  const result = db.prepare("SELECT status,error FROM generation_jobs WHERE id = ?").get(bad.id);
  assert.equal(result?.status, "failed");
  assert.match(String(result?.error), /基础版本.*校验失败/);
  assert.equal(requests.length, 19);
});
