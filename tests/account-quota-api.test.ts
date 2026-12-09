import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/database.ts';
import { normalizeImage } from '../server/images.ts';
import { digest } from '../server/generation/worker.ts';
import { createLocalObjectStorage, type ObjectStorage } from '../server/storage.ts';

async function fixture(
  t: TestContext, daily: string, bytes = '1048576', wrapStorage?: (storage: ObjectStorage) => ObjectStorage,
) {
  const limits = {
    ACCOUNT_DAILY_TASK_LIMIT: daily,
    ACCOUNT_STORAGE_LIMIT_BYTES: bytes,
  };
  const old = Object.fromEntries(Object.keys(limits).map(key => [key, process.env[key]]));
  Object.assign(process.env, limits);
  const dataDir = await mkdtemp(join(tmpdir(), 'looproom-quotas-api-'));
  const diskStorage = createLocalObjectStorage(dataDir);
  const app = createApp({ dataDir, mode: 'live', logger: false, storage: wrapStorage?.(diskStorage) ?? diskStorage });
  const db = openDatabase(dataDir);
  t.after(async () => {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    db.close();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function register(email: string) {
    const response = await app.inject({ method: 'POST', url: '/api/register', payload: { email, password: 'quota-testing-password' } });
    assert.equal(response.statusCode, 201);
    const cookie = response.headers['set-cookie'];
    assert.equal(typeof cookie, 'string');
    return { headers: { cookie: (cookie as string).split(';')[0] }, id: response.json().user.id as string };
  }
  const owner = await register('quota-owner@example.test');
  const other = await register('quota-other@example.test');
  return { app, db, owner, other, diskStorage };
}

test('daily quota counts accepted tasks and the first manual resume, preserves replays and resets in UTC', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-08T23:59:50.000Z') });
  const { app, db, owner, other } = await fixture(t, '3');
  const quotas = () => app.inject({ url: '/api/quotas', headers: owner.headers });
  const submit = (requestId: string) => app.inject({
    method: 'POST', url: '/api/jobs', headers: owner.headers, payload: { prompt: 'A puzzle about light', assetIds: [], requestId },
  });
  assert.equal((await app.inject('/api/quotas')).statusCode, 401);
  assert.deepEqual((await quotas()).json().daily, { limit: 3, used: 0, remaining: 3, resetsAt: '2026-12-09T00:00:00.000Z' });

  const first = await submit('first');
  assert.equal(first.statusCode, 202, first.body);
  const { id: jobId } = first.json();
  db.prepare("UPDATE generation_jobs SET status = 'failed', retryable = 1, automatic_retries = 1 WHERE id = ?").run(jobId);
  assert.equal((await quotas()).json().daily.used, 1);

  const retry = () => app.inject({ method: 'POST', url: '/api/jobs/' + jobId + '/retry', headers: owner.headers });
  assert.equal((await retry()).statusCode, 202);
  assert.equal((await retry()).statusCode, 200);
  assert.equal((await quotas()).json().daily.used, 2);

  const second = await submit('second');
  assert.equal(second.statusCode, 202);
  const maximum = await submit('third');
  assert.equal(maximum.statusCode, 429);
  assert.equal(maximum.json().code, 'DAILY_TASK_QUOTA');
  assert.equal((await submit('second')).json().id, second.json().id);
  assert.equal((await retry()).statusCode, 200);
  assert.deepEqual((await quotas()).json().daily, { limit: 3, used: 3, remaining: 0, resetsAt: '2026-12-09T00:00:00.000Z' });
  assert.equal((await app.inject({ url: '/api/quotas', headers: other.headers })).json().daily.used, 0);

  t.mock.timers.setTime(Date.parse('2026-12-09T00:00:00.000Z'));
  assert.deepEqual((await quotas()).json().daily, { limit: 3, used: 0, remaining: 3, resetsAt: '2026-12-10T00:00:00.000Z' });
  assert.equal((await submit('third')).statusCode, 202);
});

test('combined storage quota enforces exact retained file bytes and gates generation', async t => {
  const { app, db, owner, other } = await fixture(t, '20', '16');
  const uploadFile = (name: string, contents: string) => app.inject({
    method: 'POST', url: '/api/files', headers: owner.headers, payload: { name, data: Buffer.from(contents).toString('base64') },
  });
  db.prepare(`
    INSERT INTO assets (id, owner_id, name, object_key, mime, width, height, size_bytes, sha256, created_at)
    VALUES ('stored-image', ?, 'image.webp', 'uploads/stored.webp', 'image/webp', 1, 1, 6, ?, ?)
  `).run(owner.id, '0'.repeat(64), new Date().toISOString());
  db.prepare(`
    INSERT INTO videos (id, owner_id, name, mime, duration_ms, size_bytes, frames_json, created_at)
    VALUES ('stored-video', ?, 'clip.webm', 'video/webm', 1000, 4, '[{}]', ?)
  `).run(owner.id, new Date().toISOString());

  const invalid = await uploadFile('notes.txt', '1234567');
  assert.equal(invalid.statusCode, 429);
  assert.equal(invalid.json().code, 'STORAGE_QUOTA');
  const atLimit = await uploadFile('notes.txt', '123456');
  assert.equal(atLimit.statusCode, 201, atLimit.body);
  const ownerUsage = (await app.inject({ url: '/api/quotas', headers: owner.headers })).json();
  assert.deepEqual(ownerUsage.storage, { limitBytes: 16, usedBytes: 16, remainingBytes: 0 });
  const denied = await app.inject({
    method: 'POST', url: '/api/jobs', headers: owner.headers, payload: { prompt: 'New puzzle', assetIds: [] },
  });
  assert.equal(denied.statusCode, 429);
  assert.equal(denied.json().code, 'STORAGE_QUOTA');
  assert.equal((await app.inject({ url: '/api/quotas', headers: owner.headers })).json().daily.used, 0);
  assert.deepEqual((await app.inject({ url: '/api/quotas', headers: other.headers })).json().storage,
    { limitBytes: 16, usedBytes: 0, remainingBytes: 16 });
});


test('accepted feedback revisions share the daily task allowance', async t => {
  const { app, db, owner } = await fixture(t, '1');
  const created = '2025-12-08T10:00:00.000Z';
  db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run('game', owner.id, created);
  db.prepare(`
    INSERT INTO game_versions (id, game_id, object_prefix, manifest_key, manifest_sha256,
      protocol_version, title, description, cover_key, tags_json, instructions, validated_at, storage_bytes)
    VALUES ('base', 'game', 'games/game/versions/base', 'games/game/versions/base/manifest.json', ?,
      1, 'A game', 'Read the note.', 'games/game/versions/base/cover.webp', '[]', 'Press E.', ?, 64)
  `).run('0'.repeat(64), created);
  const revise = (requestId: string) => app.inject({
    method: 'POST', url: '/api/versions/base/revisions', headers: owner.headers,
    payload: { feedback: 'Show clearer instructions on opening.', requestId },
  });

  const first = await revise('feedback');
  assert.equal(first.statusCode, 202, first.body);
  assert.deepEqual((await revise('feedback')).json(), first.json());
  const next = await revise('another-feedback');
  assert.equal(next.statusCode, 429);
  assert.equal(next.json().code, 'DAILY_TASK_QUOTA');
  const quotas = (await app.inject({ url: '/api/quotas', headers: owner.headers })).json();
  assert.equal(quotas.daily.used, 1);
  assert.equal(quotas.storage.usedBytes, 64);
});

test('an image upload that loses the storage allocation race removes its write', async t => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4ioAAAAASUVORK5CYII=';
  const image = await normalizeImage(png, 'image/png');
  assert(image);
  const wroteImage = Promise.withResolvers<string>();
  const finishImage = Promise.withResolvers<void>();
  const { app, owner, diskStorage } = await fixture(t, '20', String(image.bytes.length), storage => ({
    ...storage,
    async write(key, bytes) {
      await storage.write(key, bytes);
      wroteImage.resolve(key);
      await finishImage.promise;
    },
  }));
  const uploading = app.inject({
    method: 'POST', url: '/api/assets', headers: owner.headers,
    payload: { name: 'background.png', mime: 'image/png', data: png },
  });

  let imageKey: string;
  try {
    imageKey = await Promise.race([
      wroteImage.promise,
      uploading.then(response => { throw new Error('Image returned before the allocation test: ' + response.statusCode); }),
    ]);
    const file = await app.inject({
      method: 'POST', url: '/api/files', headers: owner.headers,
      payload: { name: 'notes.txt', data: Buffer.from('a').toString('base64') },
    });
    assert.equal(file.statusCode, 201, file.body);
  } finally {
    finishImage.resolve();
  }
  const rejected = await uploading;
  assert.equal(rejected.statusCode, 429);
  assert.equal(rejected.json().code, 'STORAGE_QUOTA');
  await assert.rejects(diskStorage.read(imageKey), { code: 'ENOENT' });
  const quotas = (await app.inject({ url: '/api/quotas', headers: owner.headers })).json();
  assert.equal(quotas.storage.usedBytes, 1);
});

test('concurrent matching Remix requests replay even when the first copy fills storage', async t => {
  const sourceGameId = '22f52b89-c4cc-45ee-a131-358656839521';
  const sourceVersionId = '7a28a42a-3c6a-441e-95ee-0216d10a9751';
  const prefix = 'games/' + sourceGameId + '/versions/' + sourceVersionId;
  const manifestKey = prefix + '/manifest.json';
  const coverKey = prefix + '/cover.webp';
  const source = Buffer.from('fixture JavaScript');
  const cover = Buffer.from('fixture cover');
  const manifest = Buffer.from(JSON.stringify({
    protocolVersion: 1, gameId: sourceGameId, versionId: sourceVersionId,
    entry: { path: 'game.js', sha256: digest(source) },
    cover: { path: 'cover.webp', sha256: digest(cover) },
    assets: [], canvas: { width: 480, height: 270 }, controls: [],
  }, null, 2));
  const limit = source.length + cover.length + manifest.length;
  const arrived = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const resume = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let sourceReads = 0;
  const { app, db, owner, other, diskStorage } = await fixture(t, '1', String(limit), storage => ({
    ...storage,
    async read(key) {
      if (key === manifestKey) {
        const index = sourceReads++;
        arrived[index].resolve();
        await resume[index].promise;
      }
      return storage.read(key);
    },
  }));
  const date = new Date().toISOString();
  db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run(sourceGameId, other.id, date);
  db.prepare(`
    INSERT INTO game_versions (id, game_id, object_prefix, manifest_key, manifest_sha256, protocol_version,
      title, description, cover_key, tags_json, instructions, validated_at, remix_allowed, storage_bytes)
    VALUES (?, ?, ?, ?, ?, 1, 'A game', 'Fixture', ?, '[]', 'Play', ?, 1, ?)
  `).run(sourceVersionId, sourceGameId, prefix, manifestKey, digest(manifest), coverKey, date, limit);
  db.prepare('UPDATE games SET published_version_id = ?, published_at = ? WHERE id = ?').run(sourceVersionId, date, sourceGameId);
  await Promise.all([diskStorage.write(manifestKey, manifest), diskStorage.write(coverKey, cover), diskStorage.write(prefix + '/game.js', source)]);

  const remix = () => app.inject({
    method: 'POST', url: '/api/games/' + sourceGameId + '/remix', headers: owner.headers,
    payload: { sourceVersionId, requestId: 'same-remix' },
  });
  const first = remix();
  try {
    await Promise.race([arrived[0].promise, first.then(response => { throw new Error('First Remix returned early: ' + response.body); })]);
    const second = remix();
    await Promise.race([arrived[1].promise, second.then(response => { throw new Error('Second Remix returned early: ' + response.body); })]);
    resume[0].resolve();
    const created = await first;
    assert.equal(created.statusCode, 201, created.body);
    resume[1].resolve();
    const replay = await second;
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), created.json());
    assert.equal(db.prepare('SELECT count(*) AS count FROM games WHERE owner_id = ?').get(owner.id)?.count, 1);
    const quota = (await app.inject({ url: '/api/quotas', headers: owner.headers })).json();
    assert.equal(quota.storage.usedBytes, limit);
    assert.equal(quota.daily.used, 0);
  } finally {
    for (const gate of resume) gate.resolve();
  }
});
