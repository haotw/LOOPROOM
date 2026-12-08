import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/database.ts';
import { writeObject } from '../server/storage.ts';

async function setup(context: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'interactive-games-api-'));
  const app = createApp({ dataDir, mode: 'offline', logger: false });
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
    user, mode: 'offline',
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
      protocolVersion: 1, latestVersionId: null, publishedVersionId: null },
  ]);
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
  const manifest = Buffer.from('{}');
  const digest = createHash('sha256').update(manifest).digest('hex');
  const db = openDatabase(dataDir);
  try {
    db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run(gameId, creator.user.id, now);
    for (const id of [firstId, secondId]) {
      const prefix = `games/${gameId}/versions/${id}`;
      await writeObject(dataDir, `${prefix}/manifest.json`, manifest);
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
  assert.deepEqual((await publish(firstId, creator.cookie, true)).json(), { gameId, versionId: firstId });
  const publicVersion = (await app.inject(`/api/games/${gameId}`)).json();
  assert.equal(publicVersion.versionId, firstId);
  assert.equal(publicVersion.manifestSha256, digest);
  assert.equal((await recordEvent({ event: 'load_ready', durationMs: 35, surface: 'play' })).statusCode, 204);
  const publicScript = await app.inject(draftUrl);
  assert.equal(publicScript.statusCode, 200);
  assert.equal((await app.inject({ url: draftUrl, headers: { 'if-none-match': publicScript.headers.etag } })).statusCode, 304);

  assert.equal((await publish(secondId, creator.cookie, true)).statusCode, 200);
  assert.equal((await app.inject(`/api/games/${gameId}`)).json().versionId, secondId);
  assert.equal((await app.inject(draftUrl)).statusCode, 404);
});
