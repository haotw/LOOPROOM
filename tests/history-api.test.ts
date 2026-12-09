import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/database.ts';

const createdAt = '2026-12-08T10:00:00.000Z';
const updatedAt = '2026-12-08T12:00:00.000Z';
const root = '/api/mine/game';

async function fixture(context: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'looproom-history-'));
  const app = createApp({ dataDir, mode: 'live', logger: false });
  const db = openDatabase(dataDir);
  context.after(async () => {
    db.close();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function register(email: string) {
    const response = await app.inject({ method: 'POST', url: '/api/register', payload: { email, password: 'history-fixture-password' } });
    assert.equal(response.statusCode, 201);
    const cookie = response.headers['set-cookie'];
    assert.equal(typeof cookie, 'string');
    return { headers: { cookie: (cookie as string).split(';')[0] }, id: response.json().user.id as string };
  }
  const owner = await register('history-owner@example.test');
  const visitor = await register('history-visitor@example.test');
  const insertGame = db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)');
  insertGame.run('game', owner.id, createdAt);
  insertGame.run('same-owner-game', owner.id, createdAt);
  insertGame.run('other-game', visitor.id, createdAt);

  function job(id: string, status: string, options: { gameId?: string; mode?: string; created?: string } = {}) {
    const gameId = options.gameId ?? 'game';
    db.prepare(`
      INSERT INTO generation_jobs (id, game_id, owner_id, prompt, mode, status, step, created_at, updated_at, retryable, error)
      VALUES (?, ?, ?, 'private input', ?, ?, ?, ?, ?, ?, ?)
    `).run(id, gameId, gameId === 'other-game' ? visitor.id : owner.id, options.mode ?? 'live', status,
      status === 'failed' ? 'coding' : 'ready', options.created ?? createdAt, updatedAt, status === 'failed' ? 1 : 0,
      status === 'failed' ? 'Retryable provider failure' : null);
  }

  function version(id: string, jobId: string | null, options: { gameId?: string; created?: string } = {}) {
    const gameId = options.gameId ?? 'game';
    const prefix = `games/${gameId}/versions/${id}`;
    db.prepare(`
      INSERT INTO game_versions (id, game_id, job_id, object_prefix, manifest_key, manifest_sha256,
        protocol_version, title, description, cover_key, tags_json, instructions, validated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'A game', ?, '[]', 'Press E', ?)
    `).run(id, gameId, jobId, prefix, `${prefix}/manifest.json`, '0'.repeat(64),
      jobId ? 2 : 1, `Version ${id}`, `${prefix}/cover.webp`, options.created ?? createdAt);
  }

  return { app, db, owner, visitor, job, version };
}

test('history routes hide missing and foreign games and return empty pages for an owner', async context => {
  const { app, owner, visitor } = await fixture(context);
  for (const path of ['jobs', 'versions']) {
    const route = `${root}/${path}`;
    assert.equal((await app.inject(route)).statusCode, 401);
    assert.equal((await app.inject({ url: route, headers: visitor.headers })).statusCode, 404);
    assert.equal((await app.inject({ url: `/api/mine/missing/${path}`, headers: owner.headers })).statusCode, 404);
    const result = await app.inject({ url: route, headers: owner.headers });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json(), {
      game: { id: 'game', title: '未命名游戏', publishedVersionId: null },
      [path]: [], nextCursor: null,
    });
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal((await app.inject({ url: route + '?cursor=not-a-cursor', headers: owner.headers })).statusCode, 400);
  }
  for (const query of ['status=unknown', 'status=', 'status=failed&status=pending']) {
    assert.equal((await app.inject({ url: `${root}/jobs?${query}`, headers: owner.headers })).statusCode, 400);
  }
});

test('job history applies status and owner scoping, orders equal timestamps and keeps existing retry eligibility', async context => {
  const { app, db, owner, job, version } = await fixture(context);
  job('other-job', 'failed', { gameId: 'other-game' });
  job('same-owner-job', 'failed', { gameId: 'same-owner-game' });
  job('original-job', 'succeeded', { created: '2026-12-08T11:00:00.001Z' });
  version('original-version', 'original-job');
  db.prepare('UPDATE generation_jobs SET version_id = ? WHERE id = ?').run('original-version', 'original-job');
  job('offline-job', 'failed', { mode: 'offline', created: '2026-12-08T11:00:00.000Z' });
  const failedIds = Array.from({ length: 21 }, (_, index) => 'failure-' + String(index).padStart(2, '0'));
  for (const id of failedIds) job(id, 'failed');
  db.prepare('UPDATE generation_jobs SET base_version_id = ?, feedback = ?, manually_resumed = 1 WHERE id = ?')
    .run('original-version', 'Retry the old level', 'failure-20');

  const first = await app.inject({ url: `${root}/jobs?status=failed`, headers: owner.headers });
  assert.equal(first.statusCode, 200, first.body);
  const page = first.json();
  assert.deepEqual(page.game, { id: 'game', title: 'Version original-version', publishedVersionId: null });
  const expectedIds = ['offline-job', ...failedIds.toReversed()];
  assert.deepEqual(page.jobs.map(({ id }: { id: string }) => id), expectedIds.slice(0, 20));
  assert.deepEqual(page.jobs[1], {
    id: 'failure-20', status: 'failed', step: 'coding', createdAt, updatedAt, versionId: null,
    baseVersionId: 'original-version', error: 'Retryable provider failure', canRetry: false,
  });
  assert.equal(page.jobs[0].canRetry, false);
  assert.equal(page.jobs[2].canRetry, true);
  assert.equal(typeof page.nextCursor, 'string');
  const cursor = encodeURIComponent(page.nextCursor);
  const next = (await app.inject({ url: `${root}/jobs?status=failed&cursor=${cursor}`, headers: owner.headers })).json();
  assert.deepEqual(next.jobs.map(({ id }: { id: string }) => id), expectedIds.slice(20));
  assert.equal(next.nextCursor, null);
  for (const url of [
    `${root}/jobs?status=pending&cursor=${cursor}`,
    `${root}/versions?cursor=${cursor}`,
    `/api/mine/same-owner-game/jobs?status=failed&cursor=${cursor}`,
  ]) {
    assert.equal((await app.inject({ url, headers: owner.headers })).statusCode, 400);
  }
  const all = (await app.inject({ url: `${root}/jobs`, headers: owner.headers })).json();
  assert.equal(all.jobs[0].id, 'original-job');
  assert.equal(all.jobs[0].versionId, 'original-version');
});

test('version history pages without duplicates and marks only the current public version', async context => {
  const { app, db, owner, job, version } = await fixture(context);
  job('source-job', 'succeeded');
  const ids = Array.from({ length: 21 }, (_, index) => 'version-' + String(index).padStart(2, '0'));
  for (const id of ids) version(id, id === 'version-00' ? 'source-job' : null);
  version('same-owner-foreign-version', null, { gameId: 'same-owner-game' });
  version('version-previous', null, { created: '2026-12-08T09:00:00.000Z' });
  db.prepare('UPDATE games SET published_version_id = ?, published_at = ? WHERE id = ?').run('version-00', updatedAt, 'game');

  const first = await app.inject({ url: `${root}/versions`, headers: owner.headers });
  assert.equal(first.statusCode, 200, first.body);
  const page = first.json();
  assert.deepEqual(page.game, { id: 'game', title: 'Version version-20', publishedVersionId: 'version-00' });
  assert.deepEqual(page.versions.map(({ id }: { id: string }) => id), ids.toReversed().slice(0, 20));
  assert.ok(page.versions.every(({ published }: { published: boolean }) => published === false));
  const nextUrl = `${root}/versions?cursor=${encodeURIComponent(page.nextCursor)}`;
  const next = (await app.inject({ url: nextUrl, headers: owner.headers })).json();
  assert.equal(next.nextCursor, null);
  assert.deepEqual(next.versions, [
    { id: 'version-00', title: 'Version version-00', validatedAt: createdAt, jobId: 'source-job', protocolVersion: 2, published: true },
    { id: 'version-previous', title: 'Version version-previous', validatedAt: '2026-12-08T09:00:00.000Z', jobId: null, protocolVersion: 1, published: false },
  ]);

  db.prepare('UPDATE games SET unpublished_at = ? WHERE id = ?').run(updatedAt, 'game');
  const unpublished = (await app.inject({ url: nextUrl, headers: owner.headers })).json();
  assert.equal(unpublished.game.publishedVersionId, null);
  assert.equal(unpublished.versions[0].published, false);
});
