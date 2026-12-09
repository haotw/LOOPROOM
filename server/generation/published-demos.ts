import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { manifestSchema, sha256Schema } from '../../shared/protocol.ts';
import { withTransaction } from '../database.ts';
import { loadModerationFiles } from '../moderation.ts';
import type { ObjectStorage } from '../storage.ts';
import { validateGame } from '../validate-game.ts';

const publishedGameIds = [
  'da8450a9-9cc0-4561-ae5b-c372c6894b8c',
  '1a9445fe-e4d8-45d9-857f-29f2cf031c8a',
];
const metadataSchema = z.strictObject({
  title: z.string().min(1),
  description: z.string(),
  author: z.string().min(1),
  tags: z.array(z.string()),
  instructions: z.string(),
  publishedAt: z.iso.datetime(),
  manifestSha256: sha256Schema,
  remixAllowed: z.boolean(),
});

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function importPublishedDemos(db: DatabaseSync, storage: ObjectStorage): Promise<void> {
  const existingGame = db.prepare('SELECT 1 FROM games WHERE id = ?');
  for (const gameId of publishedGameIds) {
    if (existingGame.get(gameId)) continue;

    const directory = new URL('published-demos/' + gameId + '/', import.meta.url);
    const metadata = metadataSchema.parse(JSON.parse(await readFile(new URL('metadata.json', directory), 'utf8')));
    const manifest = manifestSchema.parse(JSON.parse(await readFile(new URL('manifest.json', directory), 'utf8')));
    if (manifest.gameId !== gameId) throw new Error('演示产物的作品编号不匹配。');

    const prefix = 'games/' + gameId + '/versions/' + manifest.versionId;
    const manifestKey = prefix + '/manifest.json';
    const coverKey = prefix + '/' + manifest.cover.path;
    const files = await loadModerationFiles({
      read: (key) => readFile(new URL(key.slice(prefix.length + 1), directory)),
    }, prefix, metadata.manifestSha256, coverKey);
    const entry = files.find(file => file.path === manifest.entry.path);
    if (!entry) throw new Error('演示产物缺少游戏入口。');
    await validateGame(entry.bytes.toString('utf8'), manifest);

    // Verified, immutable keys can be reused if a previous import stopped before the database commit.
    for (const { path, bytes, sha256 } of files) {
      const key = prefix + '/' + path;
      try {
        await storage.write(key, bytes);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (digest(await storage.read(key)) !== sha256) throw new Error('演示产物与已存在的对象冲突。', { cause: error });
      }
    }

    withTransaction(db, () => {
      if (existingGame.get(gameId)) return;
      const ownerId = randomUUID();
      const { title, description, author, tags, instructions, publishedAt, manifestSha256, remixAllowed } = metadata;
      db.prepare('INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)')
        .run(ownerId, 'demo-' + ownerId + '@looproom.local', author, publishedAt);
      db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run(gameId, ownerId, publishedAt);
      db.prepare(`
        INSERT INTO game_versions (id, game_id, object_prefix, manifest_key, manifest_sha256, protocol_version,
          title, description, cover_key, tags_json, instructions, validated_at, remix_allowed, storage_bytes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(manifest.versionId, gameId, prefix, manifestKey, manifestSha256, manifest.protocolVersion,
        title, description, coverKey, JSON.stringify(tags), instructions, publishedAt, Number(remixAllowed),
        files.reduce((size, file) => size + file.bytes.byteLength, 0));
      db.prepare(`
        INSERT INTO publication_reviews (version_id, game_id, manifest_sha256, files_json, status, reason,
          allow_remix, submitted_at, reviewed_at)
        VALUES (?, ?, ?, ?, 'approved', ?, ?, ?, ?)
      `).run(manifest.versionId, gameId, manifestSha256, JSON.stringify(files.map(({ path, sha256 }) => ({ path, sha256 }))),
        '已核验随仓库分发的公开 Create 演示版本。', Number(remixAllowed), publishedAt, publishedAt);
      db.prepare('UPDATE games SET published_version_id = ?, published_at = ? WHERE id = ?')
        .run(manifest.versionId, publishedAt, gameId);
    });
  }
}
