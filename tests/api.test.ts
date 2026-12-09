import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import sharp from 'sharp';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/database.ts';
import { writeObject } from '../server/storage.ts';

async function setup(context: TestContext, mode: 'live' | 'offline' = 'offline') {
  const dataDir = await mkdtemp(join(tmpdir(), 'interactive-games-api-'));
  const app = createApp({ dataDir, mode, logger: false, moderateContent: async () => ({ status: 'approved', reason: '测试审核通过' }) });
  context.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { app, dataDir };
}

async function register(app: ReturnType<typeof createApp>, email: string) {
  const response = await app.inject({
    method: 'POST', url: '/api/register', payload: { email, password: 'quiet-pencil-44' },
  });
  assert.equal(response.statusCode, 201);
  const cookie = response.headers['set-cookie'];
  assert.equal(typeof cookie, 'string');
  return { cookie: (cookie as string).split(';')[0], user: response.json().user };
}

test('session survives requests until logged out and rejects a cross-origin write', async (context) => {
  const { app } = await setup(context);
  const { cookie, user } = await register(app, '  Maya@Example.COM  ');
  assert.equal(user.email, 'maya@example.com');
  assert.deepEqual((await app.inject({ url: '/api/session', headers: { cookie } })).json(), {
    user, mode: 'offline', canReviewContent: false,
  });

  const forbidden = await app.inject({
    method: 'POST', url: '/api/logout', headers: { cookie, origin: 'http://evil.example' },
  });
  assert.equal(forbidden.statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie } })).statusCode, 204);
  assert.equal((await app.inject({ url: '/api/session', headers: { cookie } })).json().user, null);
  assert.equal((await app.inject({ url: '/api/mine', headers: { cookie } })).statusCode, 401);

  const login = await app.inject({
    method: 'POST', url: '/api/login', payload: { email: 'maya@example.com', password: 'quiet-pencil-44' },
  });
  assert.equal(login.statusCode, 200);
  assert.deepEqual(login.json(), { user });
});

test('jobs reject foreign assets and an identical retry keeps the existing game', async (context) => {
  const { app } = await setup(context);
  const creator = await register(app, 'creator@example.com');
  const outsider = await register(app, 'outsider@example.com');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4ioAAAAASUVORK5CYII=';
  const image = await app.inject({
    method: 'POST', url: '/api/assets', headers: { cookie: creator.cookie },
    payload: { name: 'reference.png', mime: 'image/png', data: png },
  });
  assert.equal(image.statusCode, 201, image.body);
  assert.equal(image.json().mime, 'image/webp');
  const assetId = image.json().id as string;
  const payload = { prompt: 'A game about building a tower', assetIds: [assetId], requestId: 'same-job' };

  const denied = await app.inject({
    method: 'POST', url: '/api/jobs', headers: { cookie: outsider.cookie }, payload,
  });
  assert.equal(denied.statusCode, 400);
  const submit = () => app.inject({ method: 'POST', url: '/api/jobs', headers: { cookie: creator.cookie }, payload });
  const original = await submit();
  assert.equal(original.statusCode, 202, original.body);
  assert.deepEqual((await submit()).json(), original.json());
  const job = original.json();
  assert.equal((await app.inject({ url: `/api/jobs/${job.id}`, headers: { cookie: outsider.cookie } })).statusCode, 404);
  assert.deepEqual((await app.inject({ url: '/api/mine', headers: { cookie: creator.cookie } })).json().games, [
    { id: job.gameId, title: '未命名游戏', prompt: payload.prompt, assetIds: [assetId], latestJobId: job.id,
      protocolVersion: 1, latestVersionId: null, publishedVersionId: null, videoId: null },
  ]);
});

test('video references are private, idempotent and available when returning to Create', async (context) => {
  const { app, dataDir } = await setup(context, 'live');
  const owner = await register(app, 'video-owner@example.com');
  const other = await register(app, 'video-other@example.com');
  const videoId = randomUUID();
  const key = `videos/${owner.user.id}/${videoId}/0.webp`;
  const bytes = Buffer.from('test poster');
  const count = 2;
  const frames = Array.from({ length: count }, (_, i) => ({
    atMs: i * 500 + 100,
    key: i === 0 ? key : key.replace('/0.webp', '/1.webp'),
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }));
  await writeObject(dataDir, key, bytes);
  const db = openDatabase(dataDir);
  try {
    db.prepare(`INSERT INTO videos (id, owner_id, name, mime, duration_ms, size_bytes, frames_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(videoId, owner.user.id, 'reference.mp4', 'video/mp4', 1000,
      bytes.length * count, JSON.stringify(frames), new Date().toISOString());
  } finally {
    db.close();
  }
  const path = `/api/videos/${videoId}`;
  assert.equal((await app.inject({ url: path })).statusCode, 401);
  for (const suffix of ['', '/poster']) {
    assert.equal((await app.inject({ url: path + suffix, headers: { cookie: other.cookie } })).statusCode, 404);
  }
  assert.deepEqual((await app.inject({ url: path, headers: { cookie: owner.cookie } })).json(),
    { id: videoId, name: 'reference.mp4', mime: 'video/mp4', durationMs: 1000, frameCount: count });
  const poster = await app.inject({ url: path + '/poster', headers: { cookie: owner.cookie } });
  assert.equal(poster.headers['cache-control'], 'private, no-store');
  assert.deepEqual(poster.rawPayload, bytes);
  const payload = { prompt: 'Follow the timing shown in the reference.', assetIds: [], requestId: 'video-job', videoId };
  const submit = (body: Record<string, unknown>, cookie = owner.cookie) =>
    app.inject({ method: 'POST', url: '/api/jobs', payload: body, headers: { cookie } });
  assert.equal((await submit(payload, other.cookie)).statusCode, 400);
  assert.equal((await submit({ ...payload, prompt: '' })).statusCode, 400);
  const queued = await submit(payload);
  assert.equal(queued.statusCode, 202);
  const job = queued.json();
  assert.equal((await submit(payload)).json().id, job.id);
  assert.equal((await submit({ ...payload, videoId: null })).statusCode, 409);
  assert.equal((await app.inject({ url: `/api/jobs/${job.id}`, headers: { cookie: owner.cookie } })).json().videoId, videoId);
  assert.equal((await app.inject({ url: '/api/mine', headers: { cookie: owner.cookie } })).json().games[0].videoId, videoId);
});

test('offline generation rejects a video reference with an actionable message', async (context) => {
  const { app } = await setup(context);
  const owner = await register(app, 'offline-video-owner@example.com');
  const response = await app.inject({
    method: 'POST', url: '/api/jobs', headers: { cookie: owner.cookie },
    payload: { prompt: 'Video-inspired arcade game', assetIds: [], videoId: randomUUID() },
  });
  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /真实模型/);
});

test('only the author can fetch a draft and confirmation switches the public version', async (context) => {
  const { app, dataDir } = await setup(context);
  const creator = await register(app, 'creator@example.com');
  const outsider = await register(app, 'outsider@example.com');
  const gameId = randomUUID();
  const firstId = randomUUID();
  const secondId = randomUUID();
  const now = '2026-12-07T10:00:00.000Z';
  const script = Buffer.from('function init() {}');
  const cover = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#334455' } }).webp().toBuffer();
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  let firstDigest = '';
  const db = openDatabase(dataDir);
  try {
    db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run(gameId, creator.user.id, now);
    for (const id of [firstId, secondId]) {
      const prefix = `games/${gameId}/versions/${id}`;
      const manifest = Buffer.from(JSON.stringify({
        protocolVersion: 1, gameId, versionId: id, canvas: { width: 320, height: 240 },
        entry: { path: 'game.js', sha256: sha256(script) }, cover: { path: 'cover.webp', sha256: sha256(cover) },
        assets: [], controls: [],
      }));
      const digest = sha256(manifest);
      if (id === firstId) firstDigest = digest;
      await writeObject(dataDir, `${prefix}/manifest.json`, manifest);
      await writeObject(dataDir, `${prefix}/cover.webp`, cover);
      await writeObject(dataDir, `${prefix}/game.js`, script);
      db.prepare(`INSERT INTO game_versions (
      id, game_id, object_prefix, manifest_key, manifest_sha256, protocol_version, title, description,
      cover_key, tags_json, instructions, validated_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, '[]', ?, ?)`)
        .run(id, gameId, prefix, `${prefix}/manifest.json`, digest, 'Tower Game', 'Build a tower', `${prefix}/cover.webp`, 'Arrow keys', now);
    }
  } finally {
    db.close();
  }

  assert.deepEqual((await app.inject('/api/games')).json(), { games: [] });
  const draftUrl = `/api/objects/${firstId}/game.js`;
  assert.equal((await app.inject(draftUrl)).statusCode, 404);
  assert.equal((await app.inject({ url: draftUrl, headers: { cookie: outsider.cookie } })).statusCode, 404);
  const authorDraft = await app.inject({ url: draftUrl, headers: { cookie: creator.cookie } });
  assert.equal(authorDraft.statusCode, 200);
  assert.equal(authorDraft.headers['cache-control'], 'private, no-store');
  assert.equal(authorDraft.headers['content-type'], 'application/octet-stream');
  assert.equal(authorDraft.headers['x-content-type-options'], 'nosniff');
  assert.equal(authorDraft.body, script.toString());
  assert.equal((await app.inject({ url: `/api/objects/${firstId}/%2e%2e%2f${secondId}%2fgame.js`, headers: { cookie: creator.cookie } })).statusCode, 404);


  const recordEvent = (event: Record<string, unknown>, cookie?: string) => app.inject({
    method: 'POST', url: '/api/play-events', headers: cookie ? { cookie } : undefined,
    payload: { versionId: firstId, event: 'load_cancelled', surface: 'preview', attemptId: randomUUID(), ...event },
  });
  assert.equal((await recordEvent({ attemptId: 'invalid id' }, creator.cookie)).statusCode, 400);
  assert.equal((await recordEvent({ event: 'play_ended', result: 'unknown' }, creator.cookie)).statusCode, 400);
  assert.equal((await recordEvent({})).statusCode, 404);
  assert.equal((await recordEvent({}, outsider.cookie)).statusCode, 404);
  assert.equal((await recordEvent({}, creator.cookie)).statusCode, 204);

  const publish = (versionId: string, cookie: string, confirmed: boolean) => app.inject({
    method: 'POST', url: `/api/versions/${versionId}/publish`, headers: { cookie }, payload: { confirmed },
  });
  assert.equal((await publish(firstId, outsider.cookie, true)).statusCode, 404);
  assert.equal((await publish(firstId, creator.cookie, false)).statusCode, 400);
  assert.deepEqual((await publish(firstId, creator.cookie, true)).json(), { gameId, versionId: firstId, status: 'approved', reason: '测试审核通过' });
  const publicVersion = (await app.inject(`/api/games/${gameId}`)).json();
  assert.equal(publicVersion.versionId, firstId);
  assert.equal(publicVersion.manifestSha256, firstDigest);
  assert.equal((await recordEvent({ event: 'load_ready', durationMs: 35, surface: 'play' })).statusCode, 204);
  const publicScript = await app.inject(draftUrl);
  assert.equal(publicScript.statusCode, 200);
  assert.equal((await app.inject({ url: draftUrl, headers: { 'if-none-match': publicScript.headers.etag } })).statusCode, 304);

  assert.equal((await publish(secondId, creator.cookie, true)).statusCode, 200);
  assert.equal((await app.inject(`/api/games/${gameId}`)).json().versionId, secondId);
  assert.equal((await app.inject(draftUrl)).statusCode, 404);
});
