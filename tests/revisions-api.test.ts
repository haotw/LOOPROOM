import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/database.ts';

const now = '2026-12-08T12:00:00.000Z';

async function fixture(t: TestContext, mode: 'live' | 'offline' = 'live') {
  const dataDir = await mkdtemp(join(tmpdir(), 'looproom-revisions-'));
  const app = createApp({ dataDir, mode, logger: false });
  const db = openDatabase(dataDir);
  t.after(async () => {
    db.close();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function author(email: string) {
    const response = await app.inject({ method: 'POST', url: '/api/register', payload: { email, password: 'fixture-passphrase' } });
    assert.equal(response.statusCode, 201);
    const cookie = response.headers['set-cookie'];
    assert.equal(typeof cookie, 'string');
    return { headers: { cookie: (cookie as string).split(';')[0] }, id: response.json().user.id as string };
  }

  const owner = await author('revision-owner@example.test');
  const outsider = await author('revision-other@example.test');
  const brief = 'An original relay puzzle. Keep the orange memory tokens.';
  db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run('game', owner.id, now);
  db.prepare('INSERT INTO videos (id, owner_id, name, mime, duration_ms, size_bytes, frames_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('ref-video', owner.id, 'relay.webm', 'video/webm', 1000, 1, '[{}]', now);
  db.prepare("INSERT INTO generation_jobs (id, game_id, owner_id, prompt, mode, protocol_version, video_id, status, step, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 2, ?, 'succeeded', 'ready', ?, ?)")
    .run('base-job', 'game', owner.id, brief, mode, 'ref-video', now, now);
  const asset = db.prepare("INSERT INTO assets (id, owner_id, name, object_key, mime, width, height, size_bytes, sha256, created_at) VALUES (?, ?, ?, ?, 'image/webp', 16, 16, 1, ?, ?)");
  const link = db.prepare('INSERT INTO job_assets (job_id, asset_id, position, purpose) VALUES (?, ?, ?, ?)');
  for (const [index, id] of ['asset-z', 'asset-a'].entries()) {
    asset.run(id, owner.id, id, 'uploads/' + id, '0'.repeat(64), now);
    link.run('base-job', id, index, index === 0 ? 'background' : 'token');
  }

  function version(id: string, jobId: string | null, protocol: 1 | 2) {
    const prefix = 'games/game/versions/' + id;
    db.prepare('INSERT INTO game_versions (id,game_id,job_id,object_prefix,manifest_key,manifest_sha256,protocol_version,title,description,cover_key,tags_json,instructions,validated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, 'game', jobId, prefix, prefix + '/manifest.json', '0'.repeat(64), protocol, 'Relay', 'Remember the route.', prefix + '/cover.webp', '[]', 'Press E.', now);
  }
  version('base', 'base-job', 2);
  version('legacy', null, 1);
  db.prepare('UPDATE games SET published_version_id = ?, published_at = ? WHERE id = ?').run('base', now, 'game');
  return { app, db, dataDir, owner, outsider, brief, version };
}

const pathFor = (version: string) => '/api/versions/' + version + '/revisions';

test('author can enqueue exact-base revisions with inherited inputs and chronological private history', async t => {
  const { app, db, owner, outsider, brief, version } = await fixture(t);
  const post = (versionId: string, feedback: string, requestId: string, headers = owner.headers) =>
    app.inject({ method: 'POST', url: pathFor(versionId), headers, payload: { feedback, requestId } });
  const payload = { feedback: 'Make the timer visible.', requestId: 'feedback-1' };

  assert.equal((await app.inject({ url: pathFor('base') })).statusCode, 401);
  assert.equal((await app.inject({ url: pathFor('base'), headers: outsider.headers })).statusCode, 404);
  assert.equal((await post('base', payload.feedback, payload.requestId, outsider.headers)).statusCode, 404);
  assert.deepEqual((await app.inject({ url: pathFor('base'), headers: owner.headers })).json(), { revisions: [] });

  const [first, same] = await Promise.all([
    post('base', '  ' + payload.feedback + '  ', payload.requestId),
    post('base', payload.feedback, payload.requestId),
  ]);
  assert.equal(first.statusCode, 202, first.body);
  assert.equal(same.statusCode, 202, same.body);
  assert.deepEqual(first.json(), same.json());
  const firstId = first.json().id as string;
  const job = db.prepare('SELECT prompt, protocol_version, video_id, base_version_id, feedback FROM generation_jobs WHERE id = ?').get(firstId);
  assert.deepEqual({ ...job }, { prompt: brief, protocol_version: 2, video_id: 'ref-video', base_version_id: 'base', feedback: payload.feedback });
  assert.deepEqual(db.prepare('SELECT asset_id, position, purpose FROM job_assets WHERE job_id = ? ORDER BY position').all(firstId).map(row => ({ ...row })), [
    { asset_id: 'asset-z', position: 0, purpose: 'background' },
    { asset_id: 'asset-a', position: 1, purpose: 'token' },
  ]);
  assert.equal((await post('legacy', payload.feedback, payload.requestId)).statusCode, 409);
  assert.equal((await post('base', 'Different feedback.', payload.requestId)).statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: '/api/jobs', headers: owner.headers, payload: {
    gameId: 'game', prompt: brief, protocolVersion: 2, videoId: 'ref-video', assetIds: ['asset-z', 'asset-a'], requestId: payload.requestId,
  } })).statusCode, 409);

  version('child', firstId, 2);
  db.prepare("UPDATE generation_jobs SET status = 'succeeded', step = 'ready', version_id = ? WHERE id = ?").run('child', firstId);
  const next = await post('child', 'Increase the timer font.', 'feedback-2');
  assert.equal(next.statusCode, 202, next.body);
  const nextId = next.json().id as string;
  assert.equal(db.prepare('SELECT prompt FROM generation_jobs WHERE id = ?').get(nextId)?.prompt, brief);

  const history = (await app.inject({ url: pathFor('legacy'), headers: owner.headers })).json().revisions;
  assert.deepEqual(history.map((entry: Record<string, unknown>) => ({ ...entry, createdAt: 'provided' })), [
    { id: firstId, baseVersionId: 'base', feedback: payload.feedback, status: 'succeeded', step: 'ready', versionId: 'child', error: null, canRetry: false, createdAt: 'provided' },
    { id: nextId, baseVersionId: 'child', feedback: 'Increase the timer font.', status: 'pending', step: 'queued', versionId: null, error: null, canRetry: false, createdAt: 'provided' },
  ]);
  assert.ok(history.every((entry: { createdAt: string }) => Number.isFinite(Date.parse(entry.createdAt))));
  assert.equal(db.prepare('SELECT published_version_id FROM games WHERE id = ?').get('game')?.published_version_id, 'base');
});

test('uses legacy metadata, validates feedback and shares the outstanding job quota', async t => {
  const { app, db, owner } = await fixture(t);
  const post = (feedback: unknown, requestId: string) =>
    app.inject({ method: 'POST', url: pathFor('legacy'), headers: owner.headers, payload: { feedback, requestId } });
  assert.equal((await post('  ', 'empty')).statusCode, 400);
  assert.equal((await post(37, 'numeric')).statusCode, 400);
  assert.equal((await post('a'.repeat(4001), 'too-long')).statusCode, 400);

  const first = await post('Add a quieter sound.', 'legacy-turn');
  assert.equal(first.statusCode, 202, first.body);
  const jobId = first.json().id;
  const job = db.prepare('SELECT prompt, protocol_version, video_id, base_version_id FROM generation_jobs WHERE id = ?').get(jobId);
  assert.match(String(job?.prompt), /Remember the route\.[\s\S]*Press E\./);
  assert.equal(job?.protocol_version, 1);
  assert.equal(job?.video_id, null);
  assert.equal(job?.base_version_id, 'legacy');

  for (let i = 0; i < 2; i++) {
    const result = await app.inject({ method: 'POST', url: '/api/jobs', headers: owner.headers, payload: {
      prompt: 'A separate game ' + i, assetIds: [], requestId: 'ordinary-' + i,
    } });
    assert.equal(result.statusCode, 202, result.body);
  }
  assert.equal((await post('Over quota.', 'overflow')).statusCode, 429);
  assert.equal((await post('Add a quieter sound.', 'legacy-turn')).json().id, jobId);
});

test('offline authors can read version history and get an actionable rejection when submitting feedback', async t => {
  const { app, owner } = await fixture(t, 'offline');
  const response = await app.inject({ method: 'POST', url: pathFor('base'), headers: owner.headers, payload: { feedback: 'Show instructions.' } });
  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /\u771f\u5b9e\u6a21\u578b/);
  assert.deepEqual((await app.inject({ url: pathFor('base'), headers: owner.headers })).json(), { revisions: [] });
});

test('adds nullable revision fields to a preexisting database and preserves the base version', async t => {
  const { db, dataDir } = await fixture(t);
  db.exec('ALTER TABLE generation_jobs DROP COLUMN feedback; ALTER TABLE generation_jobs DROP COLUMN base_version_id');
  const migrated = openDatabase(dataDir);
  try {
    const original = migrated.prepare('SELECT base_version_id, feedback, protocol_version, video_id FROM generation_jobs WHERE id = ?').get('base-job');
    assert.deepEqual({ ...original }, { base_version_id: null, feedback: null, protocol_version: 2, video_id: 'ref-video' });
    assert.equal(migrated.prepare('SELECT job_id FROM game_versions WHERE id = ?').get('base')?.job_id, 'base-job');
    assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    migrated.close();
  }
});
