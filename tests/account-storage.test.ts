import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { accountStorageUsage, AccountStorageQuotaError, checkAccountStorage, refreshLegacyAccountStorage } from '../server/account-storage.ts';
import { openDatabase } from '../server/database.ts';
import { examples3d } from '../server/generation/examples-3d.ts';
import { setupDemo } from '../server/generation/seed.ts';
import { claimJob, digest, runJob } from '../server/generation/worker.ts';
import type { ObjectStorage } from '../server/storage.ts';

const now = '2026-12-08T00:00:00.000Z';

async function setup(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'looproom-account-storage-'));
  const db = openDatabase(dataDir);
  t.after(async () => {
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const objects = new Map<string, Buffer>();
  const storage: ObjectStorage = {
    async read(key) {
      const bytes = objects.get(key);
      if (!bytes) throw Object.assign(new Error('fixture object missing'), { code: 'ENOENT' });
      return bytes;
    },
    async write(key, data) {
      assert.ok(!objects.has(key));
      objects.set(key, Buffer.from(data));
    },
    async remove(key) { objects.delete(key); },
  };
  function owner(id: string) {
    db.prepare('INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)')
      .run(id, id + '@storage.example.test', id, now);
    db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run(id + '-game', id, now);
  }
  return { dataDir, db, storage, objects, owner };
}

function setting(t: TestContext, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

test('account storage combines input bytes and verified legacy bundle objects', async t => {
  const { db, storage, objects, owner } = await setup(t);
  owner('alice');
  owner('bob');
  const gameId = 'alice-game';
  const entry = Buffer.from('fixture source');
  const cover = Buffer.from('fixture cover');
  const texture = Buffer.from('fixture texture');
  const manifest = {
    protocolVersion: 1, gameId, versionId: 'legacy',
    entry: { path: 'game.js', sha256: digest(entry) },
    cover: { path: 'cover.webp', sha256: digest(cover) },
    assets: [{ id: 'tile', path: 'assets/tile.webp', sha256: digest(texture) }],
    canvas: { width: 480, height: 270 }, controls: [],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  function recordVersion(versionId: string) {
    const prefix = 'games/' + gameId + '/versions/' + versionId;
    db.prepare(`
      INSERT INTO game_versions (id, game_id, object_prefix, manifest_key, manifest_sha256, protocol_version,
        title, description, cover_key, tags_json, instructions, validated_at)
      VALUES (?, ?, ?, ?, ?, 1, 'Fixture', 'Fixture', ?, '[]', 'Fixture', ?)
    `).run(versionId, gameId, prefix, prefix + '/manifest.json', digest(manifestBytes), prefix + '/cover.webp', now);
    return prefix;
  }
  const prefix = recordVersion('legacy');
  recordVersion('missing');
  objects.set(prefix + '/manifest.json', manifestBytes);
  objects.set(prefix + '/game.js', entry);
  objects.set(prefix + '/assets/tile.webp', texture);
  objects.set(prefix + '/untracked.webp', Buffer.alloc(512));
  db.prepare(`
    INSERT INTO assets (id, owner_id, name, object_key, mime, width, height, size_bytes, sha256, created_at)
    VALUES ('image', 'alice', 'fixture.webp', 'uploads/alice/image.webp', 'image/webp', 1, 1, 10, ?, ?)
  `).run(digest(texture), now);
  db.prepare(`
    INSERT INTO videos (id, owner_id, name, mime, duration_ms, size_bytes, frames_json, created_at)
    VALUES ('video', 'alice', 'fixture.mp4', 'video/mp4', 100, 20, '[{}]', ?)
  `).run(now);
  db.prepare(`
    INSERT INTO reference_files (id, owner_id, name, format, size_bytes, content, created_at)
    VALUES ('ref', 'alice', 'fixture.txt', 'txt', 30, 'fixture text', ?)
  `).run(now);

  const retained = manifestBytes.length + entry.length + texture.length;
  assert.equal(accountStorageUsage(db, 'alice'), 60);
  await assert.rejects(refreshLegacyAccountStorage(db, {
    ...storage, async read() { throw Object.assign(new Error('storage unavailable'), { code: 'ESTORAGE' }); },
  }, 'alice'), { code: 'ESTORAGE' });
  await refreshLegacyAccountStorage(db, storage, 'alice');
  assert.equal(accountStorageUsage(db, 'alice'), 60 + retained);
  assert.equal(accountStorageUsage(db, 'bob'), 0);
  assert.equal(db.prepare('SELECT storage_bytes FROM game_versions WHERE id = ?').get('missing')?.storage_bytes, null);
  setting(t, 'ACCOUNT_STORAGE_LIMIT_BYTES', String(60 + retained + 1));
  assert.doesNotThrow(() => checkAccountStorage(db, 'alice'));
  assert.throws(() => checkAccountStorage(db, 'alice', 2), AccountStorageQuotaError);
});

test('generation rolls back only its own writes when storage fills before commit', async t => {
  const { db, storage, objects, owner, dataDir } = await setup(t);
  owner('alice');
  const limit = 1024 * 1024;
  setting(t, 'ACCOUNT_STORAGE_LIMIT_BYTES', String(limit));
  objects.set('other-version', Buffer.from('existing'));
  db.prepare(`
    INSERT INTO generation_jobs (id, game_id, owner_id, prompt, mode, protocol_version, created_at, updated_at)
    VALUES ('job', 'alice-game', 'alice', ?, 'offline', 2, ?, ?)
  `).run(examples3d['relay-arena'].prompt, now, now);
  const race: ObjectStorage = {
    ...storage,
    async write(key, data) {
      await storage.write(key, data);
      if (key.endsWith('/manifest.json')) {
        db.prepare(`
          INSERT INTO assets (id, owner_id, name, object_key, mime, width, height, size_bytes, sha256, created_at)
          VALUES ('concurrent', 'alice', 'fixture.webp', 'uploads/alice/fixture.webp', 'image/webp', 1, 1, ?, ?, ?)
        `).run(limit, digest(Buffer.from(data)), now);
      }
    },
  };
  const claimedJob = claimJob(db, 'offline', 'job');
  assert.ok(claimedJob);
  await runJob(db, dataDir, claimedJob, { endpoint: '' }, race);
  const job = db.prepare("SELECT status, error, version_id FROM generation_jobs WHERE id = 'job'").get();
  assert.equal(job?.status, 'failed');
  assert.match(String(job?.error), /存储配额/);
  assert.equal(job?.version_id, null);
  assert.equal(db.prepare('SELECT count(*) AS count FROM game_versions').get()?.count, 0);
  assert.equal(accountStorageUsage(db, 'alice'), limit);
  assert.deepEqual([...objects.keys()], ['other-version']);
});

test('the internal demo seed retains accurately counted bundles under tiny account limits', async t => {
  const { db, storage, dataDir, objects, owner } = await setup(t);
  setting(t, 'ACCOUNT_DAILY_TASK_LIMIT', '1');
  setting(t, 'ACCOUNT_STORAGE_LIMIT_BYTES', '1');
  owner('alice');
  await setupDemo(dataDir, storage);

  const versions = db.prepare(`
    SELECT v.object_prefix, v.storage_bytes
    FROM game_versions v JOIN games g ON g.published_version_id = v.id
  `).all();
  assert.equal(versions.length, 5);
  for (const version of versions) {
    const retained = [...objects].filter(([key]) => key.startsWith(version.object_prefix + '/'));
    assert.ok(retained.length >= 3, String(version.object_prefix));
    assert.equal(version.storage_bytes, retained.reduce((sum, [, bytes]) => sum + bytes.length, 0));
  }

  assert.equal(accountStorageUsage(db, 'alice'), 0);
  assert.doesNotThrow(() => checkAccountStorage(db, 'alice', 1));
  assert.throws(() => checkAccountStorage(db, 'alice', 2), AccountStorageQuotaError);
});
