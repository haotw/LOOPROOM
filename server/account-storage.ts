import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { manifestSchema, MAX_ASSET_BYTES, MAX_GAME_BYTES, MAX_MANIFEST_BYTES } from '../shared/protocol.ts';
import type { ObjectStorage } from './storage.ts';

const defaultAccountStorageLimit = 256 * 1024 * 1024;

export class AccountStorageQuotaError extends Error {
  constructor() {
    super('账户存储配额不足，无法保存这次写入。');
  }
}

export function getAccountStorageLimit(): number {
  const raw = process.env.ACCOUNT_STORAGE_LIMIT_BYTES?.trim();
  if (!raw) return defaultAccountStorageLimit;
  const bytes = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(bytes)) {
    throw new Error('ACCOUNT_STORAGE_LIMIT_BYTES 必须为正整数。');
  }
  return bytes;
}

export function accountStorageUsage(db: DatabaseSync, ownerId: string): number {
  const result = db.prepare(`
    SELECT
      coalesce((SELECT sum(size_bytes) FROM assets WHERE owner_id = ?), 0) +
      coalesce((SELECT sum(size_bytes) FROM videos WHERE owner_id = ?), 0) +
      coalesce((SELECT sum(size_bytes) FROM reference_files WHERE owner_id = ?), 0) +
      coalesce((SELECT sum(v.storage_bytes) FROM game_versions v JOIN games g ON g.id = v.game_id WHERE g.owner_id = ?), 0)
      AS bytes
  `).get(ownerId, ownerId, ownerId, ownerId) as { bytes: number };
  return result.bytes;
}

export function checkAccountStorage(db: DatabaseSync, ownerId: string, additionalBytes = 1): void {
  if (additionalBytes > getAccountStorageLimit() - accountStorageUsage(db, ownerId)) {
    throw new AccountStorageQuotaError();
  }
}

type LegacyVersion = {
  id: string;
  game_id: string;
  object_prefix: string;
  manifest_key: string;
  manifest_sha256: string;
  protocol_version: number;
};

function invalidBundle(): Error {
  return new Error('旧版本产物校验失败，暂时无法核对账户存储用量。');
}

async function readLegacyObject(storage: ObjectStorage, key: string, sha256: string, byteLimit: number) {
  let bytes: Buffer;
  try {
    bytes = await storage.read(key);
  } catch (error) {
    // Older records can reference objects that were never retained or have been removed.
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!bytes.byteLength || bytes.byteLength > byteLimit || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw invalidBundle();
  }
  return bytes;
}

export async function refreshLegacyAccountStorage(db: DatabaseSync, storage: ObjectStorage, ownerId: string): Promise<void> {
  const versions = db.prepare(`
    SELECT v.id, v.game_id, v.object_prefix, v.manifest_key, v.manifest_sha256, v.protocol_version
    FROM game_versions v JOIN games g ON g.id = v.game_id
    WHERE g.owner_id = ? AND v.storage_bytes IS NULL
  `).all(ownerId) as LegacyVersion[];
  const save = db.prepare('UPDATE game_versions SET storage_bytes = ? WHERE id = ? AND storage_bytes IS NULL');
  for (const version of versions) {
    const manifestBytes = await readLegacyObject(storage, version.manifest_key, version.manifest_sha256, MAX_MANIFEST_BYTES);
    if (!manifestBytes) continue;
    const prefix = 'games/' + version.game_id + '/versions/' + version.id;
    if (version.object_prefix !== prefix || version.manifest_key !== prefix + '/manifest.json') throw invalidBundle();
    let manifest;
    try {
      manifest = manifestSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)));
    } catch {
      throw invalidBundle();
    }
    if (manifest.gameId !== version.game_id || manifest.versionId !== version.id || manifest.protocolVersion !== version.protocol_version) {
      throw invalidBundle();
    }
    const resources = [
      { ...manifest.entry, byteLimit: MAX_GAME_BYTES },
      ...[manifest.cover, ...manifest.assets].map(resource => ({ ...resource, byteLimit: MAX_ASSET_BYTES })),
    ];
    let bytes = manifestBytes.byteLength;
    for (const { path, sha256, byteLimit } of resources) {
      const object = await readLegacyObject(storage, prefix + '/' + path, sha256, byteLimit);
      bytes += object?.byteLength ?? 0;
    }
    save.run(bytes, version.id);
  }
}
