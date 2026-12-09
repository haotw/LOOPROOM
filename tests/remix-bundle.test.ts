import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { copyRemixBundle } from '../server/generation/remix-bundle.ts';
import type { ObjectStorage } from '../server/storage.ts';
import { manifestSchema } from '../shared/protocol.ts';

const sourcePrefix = 'games/original/versions/release';
const targetPrefix = 'games/remix/versions/draft';
const destination = { gameId: 'remix', versionId: 'draft' };

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function fixture() {
  const entry = Buffer.from('export function createGame() {}');
  const cover = Buffer.from('cover');
  const image = Buffer.from('image');
  const manifest = manifestSchema.parse({
    protocolVersion: 1,
    gameId: 'original',
    versionId: 'release',
    entry: { path: 'game.js', sha256: digest(entry) },
    cover: { path: 'cover.webp', sha256: digest(cover) },
    assets: [{ id: 'image', path: 'assets/image.webp', sha256: digest(image) }],
    canvas: { width: 320, height: 200 },
    controls: [],
  });
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const files = new Map([
    [sourcePrefix + '/manifest.json', manifestBytes],
    [sourcePrefix + '/game.js', entry],
    [sourcePrefix + '/cover.webp', cover],
    [sourcePrefix + '/assets/image.webp', image],
    [sourcePrefix + '/private-feedback.txt', Buffer.from('private')],
  ]);
  const storage: ObjectStorage = {
    async read(key) {
      const bytes = files.get(key);
      if (!bytes) throw new Error('missing object');
      return bytes;
    },
    async write(key, bytes) {
      if (files.has(key)) throw Object.assign(new Error('object already exists'), { code: 'EEXIST' });
      files.set(key, Buffer.from(bytes));
    },
    async remove(key) {
      files.delete(key);
    },
  };
  const source = {
    game_id: 'original',
    version_id: 'release',
    protocol_version: 1,
    object_prefix: sourcePrefix,
    manifest_key: sourcePrefix + '/manifest.json',
    manifest_sha256: digest(manifestBytes),
    cover_key: sourcePrefix + '/cover.webp',
  };
  return { files, storage, source, manifest };
}

test('copies only public files and rewrites the manifest identity', async () => {
  const { files, storage, source, manifest } = fixture();
  const copied = await copyRemixBundle(storage, source, destination);
  const bytes = await storage.read(copied.manifestKey);
  assert.equal(copied.objectPrefix, targetPrefix);
  assert.equal(copied.coverKey, targetPrefix + '/cover.webp');
  assert.equal(copied.manifestSha256, digest(bytes));
  assert.deepEqual(JSON.parse(bytes.toString('utf8')), { ...manifest, ...destination });
  assert.deepEqual(await storage.read(targetPrefix + '/assets/image.webp'), await storage.read(sourcePrefix + '/assets/image.webp'));
  assert.equal(files.has(targetPrefix + '/private-feedback.txt'), false);
  await copied.discard();
  assert.deepEqual([...files.keys()].filter(key => key.startsWith(targetPrefix)), []);
  assert.equal(files.has(sourcePrefix + '/manifest.json'), true);
});

test('cleans created files after corruption or a write conflict without deleting existing objects', async () => {
  const { files, storage, source } = fixture();
  const targetCover = targetPrefix + '/cover.webp';
  files.set(targetCover, Buffer.from('other owner'));
  await assert.rejects(copyRemixBundle(storage, source, destination), /object already exists/);
  assert.deepEqual([...files.keys()].filter(key => key.startsWith(targetPrefix)), [targetCover]);
  assert.equal(files.get(targetCover)?.toString('utf8'), 'other owner');
  files.delete(targetCover);
  files.set(sourcePrefix + '/assets/image.webp', Buffer.from('modified'));
  await assert.rejects(copyRemixBundle(storage, source, destination), /完整性/);
  assert.deepEqual([...files.keys()].filter(key => key.startsWith(targetPrefix)), []);
});

test('removes an object created by a write that reports failure', async () => {
  const { files, storage, source } = fixture();
  const write = storage.write;
  const targetEntry = targetPrefix + '/game.js';
  storage.write = async (key, bytes) => {
    if (key === targetEntry) {
      await write(key, bytes.subarray(0, 1));
      throw Object.assign(new Error('write outcome unknown'), { code: 'EIO' });
    }
    await write(key, bytes);
  };

  await assert.rejects(copyRemixBundle(storage, source, destination), /outcome unknown/);
  assert.deepEqual([...files.keys()].filter(key => key.startsWith(targetPrefix)), []);
});
