import { createHash } from 'node:crypto';
import { MAX_ASSET_BYTES, MAX_GAME_BYTES, MAX_MANIFEST_BYTES, manifestSchema } from '../../shared/protocol.ts';
import type { ObjectStorage } from '../storage.ts';

type PublishedVersion = {
  game_id: string;
  version_id: string;
  protocol_version: number;
  object_prefix: string;
  manifest_key: string;
  manifest_sha256: string;
  cover_key: string;
};

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function invalidBundle(): Error {
  return new Error('Remix 来源产物完整性校验失败。');
}

async function readVerified(storage: ObjectStorage, key: string, sha256: string, byteLimit: number): Promise<Buffer> {
  const bytes = await storage.read(key);
  if (!bytes.byteLength || bytes.byteLength > byteLimit || digest(bytes) !== sha256) throw invalidBundle();
  return bytes;
}

export async function copyRemixBundle(
  storage: ObjectStorage,
  source: PublishedVersion,
  destination: { gameId: string; versionId: string },
  checkStorage?: (bytes: number) => void,
) {
  const sourcePrefix = 'games/' + source.game_id + '/versions/' + source.version_id;
  if (source.object_prefix !== sourcePrefix || source.manifest_key !== sourcePrefix + '/manifest.json' ||
      source.cover_key !== sourcePrefix + '/cover.webp') {
    throw invalidBundle();
  }

  const sourceBytes = await readVerified(storage, source.manifest_key, source.manifest_sha256, MAX_MANIFEST_BYTES);
  const manifest = manifestSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(sourceBytes)));
  if (manifest.gameId !== source.game_id || manifest.versionId !== source.version_id ||
      manifest.protocolVersion !== source.protocol_version || destination.gameId === source.game_id) {
    throw invalidBundle();
  }

  const copiedManifest = manifestSchema.parse({ ...manifest, gameId: destination.gameId, versionId: destination.versionId });
  const objectPrefix = 'games/' + copiedManifest.gameId + '/versions/' + copiedManifest.versionId;
  const coverKey = objectPrefix + '/' + copiedManifest.cover.path;
  const manifestKey = objectPrefix + '/manifest.json';
  const manifestBytes = Buffer.from(JSON.stringify(copiedManifest, null, 2));
  if (manifestBytes.byteLength > MAX_MANIFEST_BYTES) throw invalidBundle();
  const manifestSha256 = digest(manifestBytes);
  const written = new Set<string>();

  async function writeVerified(key: string, bytes: Buffer, sha256: string, byteLimit: number) {
    written.add(key);
    try {
      await storage.write(key, bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') written.delete(key);
      throw error;
    }
    await readVerified(storage, key, sha256, byteLimit);
  }

  async function discard() {
    const removals = await Promise.allSettled([...written].map(async key => {
      await storage.remove(key);
      written.delete(key);
    }));
    const failure = removals.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  try {
    const resources = [
      { ...manifest.entry, byteLimit: MAX_GAME_BYTES },
      ...[manifest.cover, ...manifest.assets].map(resource => ({ ...resource, byteLimit: MAX_ASSET_BYTES })),
    ];
    const copies = await Promise.all(resources.map(async resource => ({
      ...resource,
      bytes: await readVerified(storage, sourcePrefix + '/' + resource.path, resource.sha256, resource.byteLimit),
    })));
    const storageBytes = copies.reduce((sum, { bytes }) => sum + bytes.byteLength, manifestBytes.byteLength);
    checkStorage?.(storageBytes);
    const writes = await Promise.allSettled(copies.map(({ path, sha256, byteLimit, bytes }) =>
      writeVerified(objectPrefix + '/' + path, bytes, sha256, byteLimit)));
    const failure = writes.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    await writeVerified(manifestKey, manifestBytes, manifestSha256, MAX_MANIFEST_BYTES);
    return { objectPrefix, manifestKey, manifestSha256, coverKey, storageBytes, discard };
  } catch (error) {
    try {
      await discard();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Remix 产物复制失败，且未能完成清理。');
    }
    throw error;
  }
}
