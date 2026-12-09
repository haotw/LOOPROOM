import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test } from "node:test";
import sharp from "sharp";
import { createApp } from "../server/app.ts";
import { openDatabase } from "../server/database.ts";
import { examples3d, read3dExample } from "../server/generation/examples-3d.ts";
import { codeGame, planGame } from "../server/generation/model.ts";
import { setupDemo } from "../server/generation/seed.ts";
import { claimJob, digest, runJob } from "../server/generation/worker.ts";
import { manifestSchema, PROTOCOL_3D_VERSION } from "../shared/protocol.ts";
import { createGameRuntime } from "../shared/runtime.ts";

suite("desktop 3D creation and publication", () => {
  test("creator plays a generated arena before publication and guests receive the same v2 artifact", async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "looproom-3d-"));
    const app = createApp({ dataDir, mode: "offline", logger: false, moderateContent: async () => ({ status: 'approved', reason: '测试审核通过' }) });
    const db = openDatabase(dataDir);
    t.after(async () => {
      await app.close();
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    const registered = await app.inject({
      method: "POST", url: "/api/register", payload: { email: "arena@looproom.test", password: "three-d-test-pass" },
    });
    assert.equal(registered.statusCode, 201);
    const token = registered.headers["set-cookie"];
    assert.ok(token);
    const headers = { cookie: (Array.isArray(token) ? token[0] : token).split(";")[0] };
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#7effcc" } }).png().toBuffer();
    const upload = await app.inject({
      method: "POST", url: "/api/assets", headers,
      payload: { name: "arena-panel.png", mime: "image/png", data: png.toString("base64") },
    });
    assert.equal(upload.statusCode, 201);
    const assetId = upload.json<{ id: string }>().id;
    const submission = await app.inject({
      method: "POST", url: "/api/jobs", headers,
      payload: {
        prompt: "做一个固定地图的第一人称 3D 训练场，用 WASD 移动、鼠标瞄准，限时标记巡逻机器人。",
        assetIds: [assetId],
        protocolVersion: PROTOCOL_3D_VERSION, requestId: "arena-with-texture",
      },
    });
    assert.equal(submission.statusCode, 202);
    const { id, gameId } = submission.json<{ id: string; gameId: string }>();
    const job = claimJob(db, "offline", id);
    assert.ok(job);
    assert.equal(job.protocol_version, 2);
    await runJob(db, dataDir, job, { endpoint: "" });

    const result = (await app.inject({ url: "/api/jobs/" + id, headers })).json<{
      status: string; versionId: string; error: string | null; protocolVersion: number; logs: Array<{ role: string; status: string }>;
    }>();
    assert.equal(result.status, "succeeded", result.error ?? undefined);
    assert.equal(result.protocolVersion, 2);
    for (const role of ["玩法设计 Agent", "游戏编程 Agent", "产物校验"]) {
      assert.ok(result.logs.some(log => log.role === role && log.status === "succeeded"), role);
    }

    const previewUrl = "/api/versions/" + result.versionId;
    const preview = await app.inject({ url: previewUrl, headers });
    assert.equal(preview.statusCode, 200);
    const meta = preview.json<{ manifestUrl: string; manifestSha256: string; protocolVersion: number }>();
    assert.equal(meta.protocolVersion, 2);
    assert.equal((await app.inject({ url: meta.manifestUrl })).statusCode, 404);
    const draft = await app.inject({ url: meta.manifestUrl, headers });
    assert.equal(digest(draft.rawPayload), meta.manifestSha256);
    const manifest = manifestSchema.parse(draft.json());
    assert.equal(manifest.protocolVersion, 2);
    assert.equal(manifest.assets[0].id, assetId);

    const folder = meta.manifestUrl.slice(0, -"manifest.json".length);
    const gameSource = await app.inject({ url: folder + manifest.entry.path, headers });
    assert.equal(digest(gameSource.rawPayload), manifest.entry.sha256);
    const runtime = await createGameRuntime(gameSource.body, manifest);
    try {
      const present = runtime.init(129);
      assert.equal(present.status, "playing");
      assert.equal(present.hud?.crosshair, true);
      assert.ok(present.objects.some(object => object.assetId === assetId));
      const turned = runtime.tick(["KeyW"], { dx: 35, dy: -10, primary: false });
      assert.ok(turned.camera.yaw > present.camera.yaw);
      assert.ok(turned.camera.pitch > present.camera.pitch);
      assert.notEqual(turned.camera.z, present.camera.z);
      assert.ok(turned.objects.some((object) => {
        const original = present.objects.find(candidate => candidate.id === object.id);
        return original && (original.x !== object.x || original.z !== object.z);
      }), "a patrol target moves independently of the camera");
    } finally {
      runtime.dispose();
    }

    const unconfirmed = await app.inject({
      method: "POST", url: previewUrl + "/publish", headers, payload: { confirmed: false },
    });
    assert.equal(unconfirmed.statusCode, 400);
    assert.equal((await app.inject({ url: "/api/games/" + gameId })).statusCode, 404);
    const published = await app.inject({
      method: "POST", url: previewUrl + "/publish", headers, payload: { confirmed: true },
    });
    assert.equal(published.statusCode, 200);
    const publicMeta = (await app.inject({ url: "/api/games/" + gameId })).json<typeof meta>();
    assert.equal(publicMeta.manifestSha256, meta.manifestSha256);
    const publicEntry = await app.inject({ url: folder + manifest.entry.path });
    assert.deepEqual(publicEntry.rawPayload, gameSource.rawPayload);
    const publicTexture = await app.inject({ url: folder + manifest.assets[0].path });
    assert.equal(publicTexture.statusCode, 200);
    assert.equal(digest(publicTexture.rawPayload), manifest.assets[0].sha256);

    await setupDemo(dataDir);
    await setupDemo(dataDir);
    const cards = (await app.inject({ url: "/api/games" })).json<{ games: Array<{ title: string; protocolVersion: number }> }>().games;
    assert.equal(cards.length, 4, "three public examples plus the independent creator publication");
    assert.ok(cards.every(card => card.protocolVersion === 2));
    assert.equal(cards.filter(card => card.title === examples3d["relay-arena"].title).length, 2);
    for (const example of Object.values(examples3d)) assert.ok(cards.some(card => card.title === example.title));
  });

  test("unmatched offline 3D prompts fail without creating a replacement draft", async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "looproom-unmatched-"));
    const app = createApp({ dataDir, mode: "offline", logger: false });
    const db = openDatabase(dataDir);
    t.after(async () => {
      await app.close();
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    const registration = await app.inject({
      method: "POST", url: "/api/register", payload: { email: "unmatched@looproom.test", password: "unmatched-demo-pass" },
    });
    assert.equal(registration.statusCode, 201);
    const token = registration.headers["set-cookie"];
    assert.ok(token);
    const headers = { cookie: (Array.isArray(token) ? token[0] : token).split(";")[0] };
    for (const prompt of ["做一个斗地主游戏，玩家对两个电脑 AI。", "做一个斗地主游戏，两名机器人按标准牌型出牌。"]) {
      const submission = await app.inject({
        method: "POST", url: "/api/jobs", headers,
        payload: { prompt, protocolVersion: 2, assetIds: [] },
      });
      assert.equal(submission.statusCode, 202);
      const { id } = submission.json<{ id: string }>();
      const job = claimJob(db, "offline", id);
      assert.ok(job);
      await runJob(db, dataDir, job, { endpoint: "" });
      const result = (await app.inject({ url: "/api/jobs/" + id, headers })).json();
      assert.equal(result.status, "failed");
      assert.equal(result.versionId, null);
      assert.match(result.error, /离线演示.*真实模型/);
      assert.deepEqual(result.logs.map(({ step, status }: { step: string; status: string }) => [step, status]), [
        ["planning", "running"],
        ["planning", "failed"],
      ]);
    }
  });

  test("opening a legacy database adds protocol 1 for existing 2D jobs", async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "looproom-legacy-"));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const app = createApp({ dataDir, mode: "offline", logger: false });
    const registration = await app.inject({
      method: "POST", url: "/api/register", payload: { email: "legacy@looproom.test", password: "legacy-pass-fixture" },
    });
    const token = registration.headers["set-cookie"];
    assert.ok(token);
    const headers = { cookie: (Array.isArray(token) ? token[0] : token).split(";")[0] };
    const job = await app.inject({ method: "POST", url: "/api/jobs", headers, payload: { prompt: "原有二维版本", assetIds: [] } });
    assert.equal(job.statusCode, 202);
    const { id } = job.json<{ id: string }>();
    await app.close();

    const database = openDatabase(dataDir);
    database.exec("ALTER TABLE generation_jobs DROP COLUMN protocol_version");
    database.close();

    const migrated = openDatabase(dataDir);
    try {
      assert.equal(migrated.prepare("SELECT protocol_version FROM generation_jobs WHERE id = ?").get(id)?.protocol_version, 1);
    } finally {
      migrated.close();
    }
  });

  test("3D live adapter sends a scene brief to the planning model and v2 contract to the programming model", async (t) => {
    const example = examples3d["relay-arena"];
    const source = await read3dExample("relay-arena");
    const calls: Array<{ role: string; content: string | Array<{ type: string; text: string }> }> = [];
    const planReply = {
      mechanics: "在固定训练场内标记移动巡逻目标。",
      controls: "键鼠",
      objective: "标记所有机器人",
      assetUse: "",
      previewCheck: "站到路线旁确认目标移动",
    };
    t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
      const messages = JSON.parse(String(request.body)).messages as typeof calls;
      calls.push(...messages);
      const content = calls.length === 2 ? planReply : {
        ...example, width: 960, height: 540, source,
      };
      return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
    });
    const options = { endpoint: "https://model.example.invalid/v1", apiKey: "fixture", model: "test-double" };
    const plan = await planGame("live", options, example.prompt, [], 2);
    const code = await codeGame("live", options, example.prompt, [], plan, undefined, 2);
    assert.equal(calls.length, 4);
    assert.match(String(calls[0].content), /玩法设计 Agent/u);
    assert.match(String(calls[0].content), /桌面单人 3D/u);
    const designInput = calls[1].content;
    assert.ok(Array.isArray(designInput));
    assert.equal(JSON.parse(designInput[0].text).protocolVersion, 2);
    assert.match(String(calls[2].content), /游戏编程 Agent/u);
    assert.match(String(calls[2].content), /camera:\{x,y,z,yaw,pitch,fov\}/u);
    assert.deepEqual(JSON.parse(String(calls[3].content)).plan, planReply);
    assert.equal(code.source, source);
  });
});
