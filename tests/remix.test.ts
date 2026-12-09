import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import sharp from 'sharp';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/database.ts';
import { createLocalObjectStorage, type ObjectStorage } from '../server/storage.ts';
import { manifestSchema } from '../shared/protocol.ts';
import { createGameRuntime } from '../shared/runtime.ts';

function digest(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex');
}

const sourceGameId = 'original-work';
const sourceVersionId = 'original-first';
const assetId = 'public-tile';
const sourceCode = [
  'let sprite;',
  'function init() { sprite = { op:"image", assetId:"public-tile", x:5, y:5, w:20, h:20 }; return JSON.stringify({ status:"playing",draw:[sprite] }); }',
  'function tick({keys}) { return JSON.stringify({ status:keys.includes("Space")?"won":"playing",draw:[sprite] }); }',
].join('\n');
const publishAt = new Date().toISOString();

async function setup(t: TestContext, decorate?: (storage: ObjectStorage) => ObjectStorage) {
  const dataDir = await mkdtemp(join(tmpdir(), 'looproom-remix-'));
  const storage = createLocalObjectStorage(dataDir);
  const app = createApp({ dataDir, mode: 'live', logger: false, moderateContent: async () => ({ status: 'approved', reason: '测试审核通过' }), storage: decorate ? decorate(storage) : storage });
  const db = openDatabase(dataDir);
  t.after(async () => {
    await app.close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function register(name: string, account: string) {
    const response = await app.inject({
      method: 'POST', url: '/api/register',
      payload: { name, email: account + '@example.invalid', password: 'quiet-pencil-44' },
    });
    assert.equal(response.statusCode, 201);
    return { id: response.json().user.id as string, headers: { cookie: String(response.headers['set-cookie']).split(';')[0] } };
  }

  const author = await register('源作者', 'source-author');
  const creator = await register('派生作者', 'remix-author');
  const third = await register('第三位作者', 'reviewer');
  const image = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#999900' } }).webp().toBuffer();
  db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run(sourceGameId, author.id, publishAt);

  async function addVersion(gameId: string, versionId: string, title = '原作标题') {
    const prefix = 'games/' + gameId + '/versions/' + versionId;
    const manifest = Buffer.from(JSON.stringify(manifestSchema.parse({
      protocolVersion: 1, gameId, versionId, canvas: { width: 320, height: 240 },
      entry: { path: 'game.js', sha256: digest(sourceCode) },
      cover: { path: 'cover.webp', sha256: digest(image) },
      assets: [{ id: assetId, path: 'assets/' + assetId + '.webp', sha256: digest(image) }],
      controls: [{ key: 'Space', label: '完成' }],
    })));
    await storage.write(prefix + '/manifest.json', manifest);
    await storage.write(prefix + '/game.js', Buffer.from(sourceCode));
    await storage.write(prefix + '/cover.webp', image);
    await storage.write(prefix + '/assets/' + assetId + '.webp', image);
    db.prepare(`
      INSERT INTO game_versions (id, game_id, object_prefix, manifest_key, manifest_sha256, protocol_version,
        title, description, cover_key, tags_json, instructions, validated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, '原创试验台', ?, '["解谜"]', '按空格获胜', ?)
    `).run(versionId, gameId, prefix, prefix + '/manifest.json', digest(manifest), title, prefix + '/cover.webp', publishAt);
    return prefix;
  }

  const sourcePrefix = await addVersion(sourceGameId, sourceVersionId);
  await storage.write(sourcePrefix + '/private-note.txt', Buffer.from('owner only'));
  const publish = (id: string, sender = author, payload: object = { confirmed: true }) =>
    app.inject({ method: 'POST', url: '/api/versions/' + id + '/publish', headers: sender.headers, payload });
  const remix = (versionId: string, requestId: string, sender = creator) =>
    app.inject({
      method: 'POST', url: '/api/games/' + sourceGameId + '/remix', headers: sender.headers,
      payload: { sourceVersionId: versionId, requestId },
    });
  return { app, db, author, creator, third, storage, image, sourcePrefix, addVersion, publish, remix };
}

test('publishing defaults off and only an author can opt the current version into Remix', async (t) => {
  const { app, author, creator, publish, remix, addVersion } = await setup(t);
  assert.equal((await publish(sourceVersionId, creator, { confirmed: true, allowRemix: true })).statusCode, 404);
  assert.equal((await publish(sourceVersionId, author, { confirmed: true, allowRemix: 'true' })).statusCode, 400);
  assert.equal((await publish(sourceVersionId)).statusCode, 200);
  assert.equal((await app.inject('/api/games/' + sourceGameId)).json().remixAllowed, false);
  assert.equal((await remix(sourceVersionId, 'default-disabled')).statusCode, 409);

  const allowedVersion = 'original-allowed';
  await addVersion(sourceGameId, allowedVersion);
  assert.equal((await publish(allowedVersion, author, { confirmed: true, allowRemix: true })).statusCode, 200);
  assert.equal((await app.inject('/api/games/' + sourceGameId)).json().remixAllowed, true);
  assert.equal((await remix(sourceVersionId, 'stale-version')).statusCode, 409);
  assert.equal((await app.inject({
    method: 'POST', url: '/api/games/' + sourceGameId + '/remix',
    payload: { sourceVersionId: allowedVersion, requestId: 'guest-request' },
  })).statusCode, 401);

  const newerVersion = 'original-newer';
  await addVersion(sourceGameId, newerVersion);
  assert.equal((await publish(newerVersion)).statusCode, 200);
  assert.equal((await app.inject('/api/games/' + sourceGameId)).json().remixAllowed, false);
  assert.equal((await remix(allowedVersion, 'old-opt-in')).statusCode, 409);
});

test('Remix creates one private playable copy and retains source credit after publication and revisions', async (t) => {
  const { app, db, author, creator, third, storage, sourcePrefix, image, publish, remix, addVersion } = await setup(t);
  const { statusCode } = await publish(sourceVersionId, author, { confirmed: true, allowRemix: true });
  assert.equal(statusCode, 200);
  const attempts = await Promise.all([
    remix(sourceVersionId, 'one-remix-request'), remix(sourceVersionId, 'one-remix-request'),
  ]);
  assert.deepEqual(attempts.map(r => r.statusCode).sort(), [200, 201], attempts.map(r => r.body).join('\n'));
  const { gameId, versionId } = attempts[0].json<{ gameId: string; versionId: string }>();
  assert.deepEqual(attempts[1].json(), { gameId, versionId });
  assert.notEqual(gameId, sourceGameId);
  assert.notEqual(versionId, sourceVersionId);

  const draftUrl = '/api/versions/' + versionId;
  assert.equal((await app.inject(draftUrl)).statusCode, 401);
  assert.equal((await app.inject({ url: draftUrl, headers: third.headers })).statusCode, 404);
  assert.equal((await app.inject('/api/games/' + gameId)).statusCode, 404);
  const meta = await app.inject({ url: draftUrl, headers: creator.headers });
  assert.equal(meta.statusCode, 200);
  const draft = meta.json();
  const credit = { gameId: sourceGameId, versionId: sourceVersionId, title: '原作标题', author: '源作者', available: true };
  assert.deepEqual(draft.remixSource, credit);
  assert.equal(draft.remixAllowed, false);

  const manifestResponse = await app.inject({ url: draft.manifestUrl, headers: creator.headers });
  assert.equal(digest(manifestResponse.rawPayload), draft.manifestSha256);
  const manifest = manifestSchema.parse(manifestResponse.json());
  assert.equal(manifest.gameId, gameId);
  assert.equal(manifest.versionId, versionId);
  const objectRoot = draft.manifestUrl.slice(0, -'manifest.json'.length);
  assert.equal((await app.inject({ url: objectRoot + 'private-note.txt', headers: creator.headers })).statusCode, 404);
  const derivedAsset = await app.inject({ url: objectRoot + 'assets/' + assetId + '.webp', headers: creator.headers });
  assert.deepEqual(derivedAsset.rawPayload, image);

  db.prepare('UPDATE games SET unpublished_at = ? WHERE id = ?').run(publishAt, sourceGameId);
  await storage.remove(sourcePrefix + '/game.js');
  const idempotent = await remix(sourceVersionId, 'one-remix-request');
  assert.equal(idempotent.statusCode, 200);
  assert.deepEqual(idempotent.json(), { gameId, versionId });
  const entry = await app.inject({ url: objectRoot + 'game.js', headers: creator.headers });
  assert.equal(entry.body, sourceCode);
  const runtime = await createGameRuntime(entry.body, manifest);
  try {
    assert.equal(runtime.init(17).status, 'playing');
    assert.equal(runtime.tick(['Space']).status, 'won');
  } finally {
    runtime.dispose();
  }

  const revision = await app.inject({
    method: 'POST', url: draftUrl + '/revisions', headers: creator.headers,
    payload: { feedback: '把完成时的颜色改为绿色', requestId: 'remix-revision' },
  });
  assert.equal(revision.statusCode, 202, revision.body);
  assert.equal((await publish(versionId, creator)).statusCode, 200);
  assert.deepEqual((await app.inject('/api/games/' + gameId)).json().remixSource, { ...credit, available: false });
  assert.equal((await app.inject('/api/games/' + gameId)).json().remixAllowed, false);

  const revisedVersion = 'remix-second';
  await addVersion(gameId, revisedVersion, '派生改版');
  assert.equal((await publish(revisedVersion, creator)).statusCode, 200);
  const revised = (await app.inject('/api/games/' + gameId)).json();
  assert.equal(revised.versionId, revisedVersion);
  assert.deepEqual(revised.remixSource, { ...credit, available: false });
  assert.equal((await app.inject('/api/games/' + sourceGameId)).statusCode, 404);
});

test('Remix discards its copied objects if the author replaces the public version during copying', async (t) => {
  const copied: string[] = [];
  let replaceRelease = () => {};
  const { db, author, storage, publish, remix, addVersion } = await setup(t, (objects) => ({
    ...objects,
    async write(key, bytes) {
      await objects.write(key, bytes);
      copied.push(key);
      if (copied.length === 1) replaceRelease();
    },
  }));
  const replacement = 'original-superseding';
  await addVersion(sourceGameId, replacement);
  assert.equal((await publish(sourceVersionId, author, { confirmed: true, allowRemix: true })).statusCode, 200);
  replaceRelease = () => {
    db.prepare('UPDATE games SET published_version_id = ? WHERE id = ?').run(replacement, sourceGameId);
  };

  const result = await remix(sourceVersionId, 'concurrent-source-change');
  assert.equal(result.statusCode, 409, result.body);
  assert.ok(copied.length > 0);
  for (const key of copied) await assert.rejects(storage.read(key), { code: 'ENOENT' });
  assert.equal(db.prepare('SELECT count(*) AS count FROM games').get()?.count, 1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM game_versions').get()?.count, 2);
});

test('Remix quota holds across concurrent requests and still permits an existing request to replay', async (t) => {
  let writes = 0;
  const { db, author, creator, publish, remix } = await setup(t, (objects) => ({
    ...objects,
    async write(key, bytes) {
      writes++;
      await objects.write(key, bytes);
    },
  }));
  assert.equal((await publish(sourceVersionId, author, { confirmed: true, allowRemix: true })).statusCode, 200);
  for (let index = 0; index < 19; index++) {
    assert.equal((await remix(sourceVersionId, 'quota-prep-' + index)).statusCode, 201);
  }
  const responses = await Promise.all(['quota-race-a', 'quota-race-b'].map(requestId => remix(sourceVersionId, requestId)));
  assert.deepEqual(responses.map(response => response.statusCode).sort(), [201, 429]);
  const stored = db.prepare(`
    SELECT count(*) AS count FROM game_remixes r JOIN games g ON g.id = r.game_id WHERE g.owner_id = ?
  `).get(creator.id);
  assert.equal(stored?.count, 20);
  const writesAtQuota = writes;
  assert.equal((await remix(sourceVersionId, 'quota-overflow')).statusCode, 429);
  assert.equal((await remix(sourceVersionId, 'quota-prep-0')).statusCode, 200);
  assert.equal(writes, writesAtQuota);
});
