import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/database.ts';
import { writeObject } from '../server/storage.ts';

type App = ReturnType<typeof createApp>;
type ModerationStatus = 'approved' | 'pending_review' | 'rejected';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function setup(t: TestContext, classify: (title: string) => ModerationStatus | Promise<ModerationStatus>) {
  const dataDir = await mkdtemp(join(tmpdir(), 'looproom-moderation-'));
  const reviewerIds: string[] = [];
  const app = createApp({
    dataDir, mode: 'offline', logger: false, reviewerIds,
    moderateContent: async ({ title }) => ({ status: await classify(title), reason: '自动审核记录' }),
  });
  let db: ReturnType<typeof openDatabase> | undefined;
  t.after(async () => {
    await app.close();
    db?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function register(name: string) {
    const response = await app.inject({ method: 'POST', url: '/api/register', payload: {
      email: name + '@example.com', name, password: 'looproom-testing-25',
    } });
    assert.equal(response.statusCode, 201, response.body);
    return { id: response.json().user.id as string, cookie: String(response.headers['set-cookie']).split(';')[0] };
  }

  const owner = await register('owner');
  const reviewer = await register('reviewer');
  const outsider = await register('outsider');
  reviewerIds.push(reviewer.id);
  const gameId = randomUUID();
  const fixtureDb = db = openDatabase(dataDir);
  const now = new Date().toISOString();
  db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run(gameId, owner.id, now);

  async function version(title: string) {
    const id = randomUUID();
    const prefix = 'games/' + gameId + '/versions/' + id;
    const entry = Buffer.from('({ init() {} })');
    const cover = Buffer.from('mock Cover WebP payload');
    const asset = Buffer.from('mock Asset WebP payload');
    const manifest = Buffer.from(JSON.stringify({
      protocolVersion: 1, gameId, versionId: id, canvas: { width: 320, height: 240 }, controls: [],
      entry: { path: 'game.js', sha256: digest(entry) },
      cover: { path: 'cover.webp', sha256: digest(cover) },
      assets: [{ id: 'tree', path: 'assets/tree.webp', sha256: digest(asset) }],
    }));
    const manifestSha256 = digest(manifest);
    await Promise.all([
      writeObject(dataDir, prefix + '/manifest.json', manifest), writeObject(dataDir, prefix + '/game.js', entry),
      writeObject(dataDir, prefix + '/cover.webp', cover), writeObject(dataDir, prefix + '/assets/tree.webp', asset),
    ]);
    fixtureDb.prepare('INSERT INTO game_versions (id, game_id, object_prefix, manifest_key, manifest_sha256, protocol_version, title, description, cover_key, tags_json, instructions, validated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)')
      .run(id, gameId, prefix, prefix + '/manifest.json', manifestSha256, title, 'description', prefix + '/cover.webp', '[]', 'instructions', now);
    return { id, prefix, manifestSha256, asset };
  }

  return { app, dataDir, owner, reviewer, outsider, gameId, version, db };
}

function publish(app: App, id: string, cookie: string, allowRemix = false, republish = false) {
  return app.inject({
    method: 'POST', url: '/api/versions/' + id + '/publish', headers: { cookie },
    payload: { confirmed: true, allowRemix, ...(republish ? { republish } : {}) },
  });
}

function decide(app: App, version: { id: string; manifestSha256: string }, cookie: string, decision = 'approve') {
  return app.inject({ method: 'POST', url: '/api/moderation/' + version.id + '/decision', headers: { cookie }, payload: {
    decision, manifestSha256: version.manifestSha256, reason: '已复核此版本',
  } });
}

test('strictly gates publication and grants reviewers access to the exact submitted files', async t => {
  const { app, dataDir, owner, reviewer, outsider, gameId, version } = await setup(t, title =>
    title === 'first' ? 'approved' : title === 'blocked' ? 'rejected' : 'pending_review');
  const first = await version('first');
  const candidate = await version('candidate');
  const blocked = await version('blocked');
  const publicDetails = () => app.inject('/api/games/' + gameId);
  const artifact = '/api/objects/' + candidate.id + '/assets/tree.webp';

  assert.equal((await publicDetails()).statusCode, 404);
  assert.equal((await publish(app, first.id, owner.cookie)).json().status, 'approved');
  assert.equal((await publish(app, candidate.id, owner.cookie, true)).json().status, 'pending_review');
  assert.equal((await publish(app, blocked.id, owner.cookie)).json().status, 'rejected');
  assert.equal((await publicDetails()).json().versionId, first.id);
  assert.equal((await app.inject(artifact)).statusCode, 404);
  assert.equal((await app.inject({ url: artifact, headers: { cookie: outsider.cookie } })).statusCode, 404);
  const reviewArtifact = await app.inject({ url: artifact, headers: { cookie: reviewer.cookie } });
  assert.equal(reviewArtifact.statusCode, 200);
  assert.equal(reviewArtifact.headers['cache-control'], 'private, no-store');
  assert.equal((await app.inject({ url: '/api/moderation', headers: { cookie: owner.cookie } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/session', headers: { cookie: reviewer.cookie } })).json().canReviewContent, true);
  const queue = await app.inject({ url: '/api/moderation', headers: { cookie: reviewer.cookie } });
  assert.equal(queue.json().reviews.length, 1);
  assert.equal(queue.json().reviews[0].versionId, candidate.id);
  assert.equal(queue.json().reviews[0].manifestSha256, candidate.manifestSha256);
  assert.deepEqual(queue.json().reviews[0].files.find((file: { path: string }) => file.path === 'assets/tree.webp'),
    { path: 'assets/tree.webp', sha256: digest(candidate.asset) });
  const preview = await app.inject({ url: '/api/versions/' + candidate.id, headers: { cookie: reviewer.cookie } });
  assert.equal(preview.json().publishedVersionId, first.id);
  assert.equal(preview.json().moderation.status, 'pending_review');
  assert.equal((await decide(app, candidate, outsider.cookie)).statusCode, 403);
  assert.equal((await decide(app, { ...candidate, manifestSha256: '0'.repeat(64) }, reviewer.cookie)).statusCode, 409);
  const assetFile = join(dataDir, 'objects', candidate.prefix, 'assets', 'tree.webp');

  await writeFile(assetFile, Buffer.from('different asset'));
  assert.equal((await app.inject({ url: artifact, headers: { cookie: reviewer.cookie } })).statusCode, 404);
  assert.equal((await decide(app, candidate, reviewer.cookie)).statusCode, 409);
  assert.equal((await publicDetails()).json().versionId, first.id);
  await writeFile(assetFile, candidate.asset);
  const approved = await decide(app, candidate, reviewer.cookie);
  assert.equal(approved.statusCode, 200, approved.body);
  assert.equal(approved.json().status, 'approved');
  assert.equal((await decide(app, candidate, reviewer.cookie)).json().status, 'approved');
  assert.equal((await publicDetails()).json().versionId, candidate.id);
  assert.equal((await publicDetails()).json().remixAllowed, true);
  assert.equal((await app.inject(artifact)).statusCode, 200);
  await writeFile(assetFile, Buffer.from('different asset'));
  assert.equal((await app.inject(artifact)).statusCode, 404);
});

test('a delayed automatic approval cannot supersede a later published submission', async t => {
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  let finish!: (value: ModerationStatus) => void;
  const delayed = new Promise<ModerationStatus>(resolve => { finish = resolve; });
  const { app, owner, gameId, version } = await setup(t, title => {
    if (title === 'slow') { start(); return delayed; }
    return 'approved';
  });
  const slow = await version('slow');
  const fast = await version('fast');
  const slowRequest = publish(app, slow.id, owner.cookie);
  await started;
  try {
    assert.equal((await publish(app, fast.id, owner.cookie)).json().status, 'approved');
  } finally {
    finish('approved');
  }
  assert.equal((await slowRequest).json().status, 'rejected');
  assert.equal((await app.inject('/api/games/' + gameId)).json().versionId, fast.id);
});

test('reviewers can reject another author’s candidate and cannot review their own version', async t => {
  const { app, owner, reviewer, outsider, gameId, version, db } = await setup(t, () => 'pending_review');
  const candidate = await version('candidate');
  await publish(app, candidate.id, owner.cookie);
  const rejected = await decide(app, candidate, reviewer.cookie, 'reject');
  assert.equal(rejected.json().status, 'rejected');
  assert.equal((await publish(app, candidate.id, owner.cookie)).json().status, 'rejected');
  assert.equal((await app.inject('/api/games/' + gameId)).statusCode, 404);
  assert.equal((await app.inject({ url: '/api/versions/' + candidate.id, headers: { cookie: outsider.cookie } })).statusCode, 404);

  const privateCandidate = await version('self');
  await publish(app, privateCandidate.id, owner.cookie);
  db.prepare('UPDATE games SET owner_id = ? WHERE id = ?').run(reviewer.id, gameId);
  assert.equal((await decide(app, privateCandidate, reviewer.cookie)).statusCode, 403);
  const queue = await app.inject({ url: '/api/moderation', headers: { cookie: reviewer.cookie } });
  assert.deepEqual(queue.json().reviews, []);
});

test('author can restore an approved version and supersede previously submitted pending reviews', async t => {
  const { app, dataDir, owner, reviewer, gameId, version } = await setup(t, title =>
    title === 'pending' ? 'pending_review' : title === 'blocked' ? 'rejected' : 'approved');
  const first = await version('first');
  const current = await version('current');
  const pending = await version('pending');
  const blocked = await version('blocked');
  assert.equal((await publish(app, first.id, owner.cookie)).json().status, 'approved');
  assert.equal((await publish(app, current.id, owner.cookie)).json().status, 'approved');
  assert.equal((await publish(app, pending.id, owner.cookie)).statusCode, 202);
  assert.equal((await publish(app, pending.id, owner.cookie)).statusCode, 202);
  assert.equal((await publish(app, blocked.id, owner.cookie)).json().status, 'rejected');
  const publicDetails = () => app.inject('/api/games/' + gameId);
  assert.equal((await publicDetails()).json().versionId, current.id);

  assert.equal((await publish(app, first.id, owner.cookie)).statusCode, 409);
  assert.equal((await publicDetails()).json().versionId, current.id);
  const assetFile = join(dataDir, 'objects', first.prefix, 'assets', 'tree.webp');
  await writeFile(assetFile, Buffer.from('different asset'));
  assert.equal((await publish(app, first.id, owner.cookie, false, true)).statusCode, 409);
  assert.equal((await publicDetails()).json().versionId, current.id);

  await writeFile(assetFile, first.asset);
  const restored = await publish(app, first.id, owner.cookie, true, true);
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(restored.json().status, 'approved');
  assert.equal((await publicDetails()).json().versionId, first.id);
  assert.equal((await publish(app, first.id, owner.cookie, false)).json().status, 'approved');
  assert.equal((await publicDetails()).json().remixAllowed, true);
  assert.equal((await decide(app, pending, reviewer.cookie)).statusCode, 409);
  assert.equal((await publicDetails()).json().versionId, first.id);
});
