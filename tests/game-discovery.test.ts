import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/database.ts';

async function setup(context: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'looproom-discovery-'));
  const app = createApp({ dataDir, mode: 'offline', logger: false });
  const db = openDatabase(dataDir);
  context.after(async () => {
    db.close();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function register(name: string, email: string) {
    const response = await app.inject({
      method: 'POST', url: '/api/register', payload: { name, email, password: 'quiet-pencil-44' },
    });
    assert.equal(response.statusCode, 201);
    const cookie = response.headers['set-cookie'];
    assert.equal(typeof cookie, 'string');
    return { id: response.json().user.id as string, headers: { cookie: (cookie as string).split(';')[0] } };
  }

  const author = await register('ÉCLAIR Workshop', 'author@example.com');
  const player = await register('Gull', 'player@example.com');
  const publishedAt = '2026-12-08T01:00:00.000Z';
  function addVersion(gameId: string, title: string, description: string, tags: string[]) {
    const versionId = randomUUID();
    const prefix = 'games/' + gameId + '/versions/' + versionId;
    db.prepare([
      'INSERT INTO game_versions',
      '(id, game_id, object_prefix, manifest_key, manifest_sha256, protocol_version, title, description, cover_key, tags_json, instructions, validated_at)',
      'VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)',
    ].join(' '))
      .run(versionId, gameId, prefix, prefix + '/manifest.json', 'a'.repeat(64), title, description, prefix + '/cover.webp',
        JSON.stringify(tags), 'Arrow keys', publishedAt);
    return versionId;
  }
  function publish(gameId: string, versionId: string) {
    db.prepare('UPDATE games SET published_version_id = ?, published_at = ?, unpublished_at = NULL WHERE id = ?')
      .run(versionId, publishedAt, gameId);
  }
  function createGame(title: string, description: string, tags: string[], visible: boolean) {
    const gameId = randomUUID();
    db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run(gameId, author.id, publishedAt);
    const versionId = addVersion(gameId, title, description, tags);
    if (visible) publish(gameId, versionId);
    return { gameId, versionId };
  }
  return { app, author, player, createGame, publish, addVersion };
}

test('keyword search matches public metadata and composition with private favorites', async (context) => {
  const { app, player, createGame } = await setup(context);
  const { gameId } = createGame('Sky Tower', 'Stack 100% blocks', ['方块益智'], true);
  const second = createGame('River Ferry', 'Cross the water', ['探险'], true);
  createGame('Sky Tower Secret', 'Private build', ['方块益智'], false);
  const favorite = await app.inject({
    method: 'POST', url: '/api/games/' + gameId + '/favorite', headers: player.headers, payload: { enabled: true },
  });
  const list = async (query: Record<string, string>, headers?: Record<string, string>) => {
    const response = await app.inject({ url: '/api/games?' + new URLSearchParams(query), headers });
    assert.equal(response.statusCode, 200);
    return response.json().games as Array<{ id: string; playCount: number; likeCount: number }>;
  };

  for (const query of ['sKy ToWeR', '100%', '块益']) {
    const games = await list({ q: query });
    assert.deepEqual(games.map(game => game.id), [gameId]);
    assert.equal(games[0].playCount, 0);
    assert.equal(games[0].likeCount, 0);
  }
  assert.deepEqual((await list({ q: 'éclair' })).map(game => game.id).sort(), [gameId, second.gameId].sort());
  assert.deepEqual(await list({ q: 'Secret' }), []);
  assert.equal(favorite.statusCode, 200);
  assert.deepEqual((await list({ q: 'Tower', favorites: '1' }, player.headers)).map(game => game.id), [gameId]);
  assert.deepEqual(await list({ q: 'River', favorites: '1' }, player.headers), []);
  assert.equal((await app.inject('/api/games?favorites=1')).statusCode, 401);
  assert.equal((await app.inject('/api/games?q=' + 'a'.repeat(121))).statusCode, 400);
  assert.equal((await app.inject('/api/games?q=first&q=second')).statusCode, 400);
});

test('likes and favorites are separate idempotent actions for signed-in users', async (context) => {
  const { app, author, player, createGame } = await setup(context);
  const { gameId } = createGame('Glass Garden', 'Keep sprouts growing', [], true);
  const draft = createGame('Private Garden', 'Work in progress', [], false);
  const details = async (headers?: Record<string, string>) => {
    const response = await app.inject({ url: '/api/games/' + gameId, headers });
    assert.equal(response.statusCode, 200);
    const { likeCount, liked, favorited, playCount } = response.json();
    return { likeCount, liked, favorited, playCount };
  };
  const mutate = (action: 'like' | 'favorite', enabled: unknown, headers?: Record<string, string>, id = gameId) =>
    app.inject({ method: 'POST', url: '/api/games/' + id + '/' + action, headers, payload: { enabled } });

  assert.deepEqual(await details(), { likeCount: 0, liked: false, favorited: false, playCount: 0 });
  assert.equal((await mutate('like', true)).statusCode, 401);
  assert.equal((await mutate('favorite', true, player.headers, draft.gameId)).statusCode, 404);
  assert.equal((await mutate('like', 'true', player.headers)).statusCode, 400);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const liked = await mutate('like', true, player.headers);
    assert.equal(liked.statusCode, 200);
    assert.deepEqual(liked.json(), { likeCount: 1, liked: true, favorited: false });
  }
  const favorite = await mutate('favorite', true, player.headers);
  assert.deepEqual(favorite.json(), { likeCount: 1, liked: true, favorited: true });
  assert.deepEqual((await mutate('favorite', true, player.headers)).json(), favorite.json());
  assert.deepEqual(await details(author.headers), { likeCount: 1, liked: false, favorited: false, playCount: 0 });
  assert.deepEqual(await details(player.headers), { likeCount: 1, liked: true, favorited: true, playCount: 0 });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual((await mutate('like', false, player.headers)).json(), { likeCount: 0, liked: false, favorited: true });
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual((await mutate('favorite', false, player.headers)).json(), { likeCount: 0, liked: false, favorited: false });
  }
});

test('only deduplicated public Play load readiness increments the game count across versions', async (context) => {
  const { app, author, createGame, publish, addVersion } = await setup(context);
  const { gameId, versionId } = createGame('Marble House', 'Roll into the target', [], true);
  const otherGame = createGame('Labyrinth', 'Find a way out', [], true);
  const draftId = addVersion(gameId, 'Marble House v2', 'Updated target', []);
  const record = (event: Record<string, string | undefined>, headers?: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/play-events', headers,
      payload: { versionId, event: 'load_ready', surface: 'play', attemptId: randomUUID(), ...event },
    });
  const useCount = async (id = gameId) =>
    (await app.inject('/api/games/' + id)).json().playCount as number;

  assert.equal(await useCount(), 0);
  assert.equal((await record({ event: 'load_started' })).statusCode, 204);
  assert.equal((await record({ surface: 'preview' }, author.headers)).statusCode, 204);
  assert.equal((await record({ versionId: draftId }, author.headers)).statusCode, 204);
  assert.equal((await record({ attemptId: undefined })).statusCode, 204);
  assert.equal(await useCount(), 0);

  const attemptId = randomUUID();
  assert.equal((await record({ attemptId })).statusCode, 204);
  assert.equal((await record({ attemptId: attemptId.toUpperCase() })).statusCode, 204);
  assert.equal((await record({ versionId: otherGame.versionId, attemptId })).statusCode, 204);
  assert.equal(await useCount(otherGame.gameId), 0);
  assert.equal(await useCount(), 1);

  publish(gameId, draftId);
  assert.equal((await record({}, author.headers)).statusCode, 204);
  assert.equal(await useCount(), 1);
  assert.equal((await record({ versionId: draftId })).statusCode, 204);
  assert.equal(await useCount(), 2);
  const games = (await app.inject('/api/games')).json().games as Array<{ id: string; playCount: number }>;
  assert.equal(games.find(game => game.id === gameId)?.playCount, 2);
});
