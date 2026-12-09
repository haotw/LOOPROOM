import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from 'fastify';
import cookiePlugin from '@fastify/cookie';
import { PROTOCOL_VERSION, PROTOCOL_3D_VERSION } from '../shared/protocol.ts';
import {
  clearSessionCookie, getUser, hashPassword, newSession, revokeSession, setSessionCookie, verifyPassword, type User,
} from './auth.ts';
import { openDatabase, withTransaction } from './database.ts';
import { dailyTaskQuota } from './account-task-quota.ts';
import {
  accountStorageUsage, AccountStorageQuotaError, checkAccountStorage, getAccountStorageLimit, refreshLegacyAccountStorage,
} from './account-storage.ts';
import { readJobUsage } from './generation/job-usage.ts';
import { copyRemixBundle } from './generation/remix-bundle.ts';
import { playEventDetailsSchema } from '../shared/play-events.ts';
import { readReferenceFile } from './reference-files.ts';
import { imageRequestLimit, maxImageBytes, normalizeImage } from './images.ts';
import { extractVideoFrames, isVideoMime, maxVideoBytes, VideoDecoderError, videoRequestLimit } from './videos.ts';
import { evaluateContent, loadModerationFiles, type ModerateContent, type ModerationInput, type ModerationResult } from './moderation.ts';
import { createLocalObjectStorage, validPath, type ObjectStorage } from './storage.ts';

type Options = {
  dataDir: string;
  storage?: ObjectStorage;
  bypassAccountQuotas?: boolean;
  mode: 'live' | 'offline';
  webRoot?: string;
  logger?: boolean;
  reviewerIds?: readonly string[];
  moderateContent?: ModerateContent;
};
type Row = Record<string, unknown>;
type VersionRow = {
  game_id: string;
  version_id: string;
  job_id: string | null;
  title: string;
  description: string;
  author: string;
  cover_key: string;
  tags_json: string;
  published_at: string | null;
  published_version_id: string | null;
  instructions: string;
  manifest_key: string;
  manifest_sha256: string;
  protocol_version: 1 | 2;
  object_prefix: string;
  owner_id: string;
  is_public: 0 | 1;
  remix_allowed: 0 | 1;
  remix_source_game_id: string | null;
  remix_source_version_id: string | null;
  remix_source_title: string | null;
  remix_source_author: string | null;
  remix_source_available: 0 | 1;
};
type ReviewFile = { path: string; sha256: string };
type ReviewRow = {
  id: number;
  game_id: string;
  version_id: string;
  manifest_sha256: string;
  files_json: string;
  status: ModerationResult['status'];
  reason: string;
  allow_remix: 0 | 1;
  auto_deadline: number | null;
  reviewer_id: string | null;
  submitted_at: string;
  reviewed_at: string | null;
};
type ReviewQueueRow = ReviewRow & Pick<VersionRow, 'title' | 'description' | 'author'>;
type DiscoveryRow = VersionRow & {
  play_count: number;
  like_count: number;
};
type DiscoveryQuery = { q?: unknown; favorites?: unknown };
type JobRow = {
  id: string;
  game_id: string;
  status: string;
  step: string;
  mode: string;
  protocol_version: 1 | 2;
  prompt: string;
  video_id: string | null;
  file_id: string | null;
  base_version_id: string | null;
  feedback: string | null;
  version_id: string | null;
  error: string | null;
  retryable: number;
  manually_resumed: number;
};
type IdempotentJob = Pick<JobRow, 'id' | 'game_id' | 'status' | 'prompt' | 'protocol_version' | 'video_id' | 'file_id' | 'base_version_id' | 'feedback'> & {
  is_remix_origin: 0 | 1;
};
type RemixRequestRow = {
  game_id: string;
  version_id: string | null;
  source_game_id: string | null;
  source_version_id: string | null;
};
type RetryableJob = Pick<JobRow, 'status' | 'mode' | 'retryable' | 'manually_resumed'>;

type JobHistoryRow = RetryableJob & Pick<JobRow, 'id' | 'step' | 'version_id' | 'base_version_id' | 'error'> & {
  created_at: string;
  updated_at: string;
};
type VersionHistoryRow = {
  id: string;
  title: string;
  validated_at: string;
  job_id: string | null;
  protocol_version: 1 | 2;
};
type HistoryGame = { id: string; title: string; publishedVersionId: string | null };
type HistoryQuery = { cursor?: unknown; status?: unknown };
type HistoryScope = { kind: 'jobs' | 'versions'; gameId: string; status: string | null };
type RevisionRow = RetryableJob & {
  id: string;
  base_version_id: string;
  feedback: string;
  step: string;
  version_id: string | null;
  error: string | null;
  created_at: string;
};
type VideoRow = {
  id: string;
  name: string;
  mime: string;
  duration_ms: number;
  frames_json: string;
};
type StoredVideoFrame = { atMs: number; key: string; sha256: string; sizeBytes: number };

class ApiError extends Error {
  statusCode: number;

  readonly code?: 'DAILY_TASK_QUOTA' | 'STORAGE_QUOTA';

  constructor(statusCode: number, message: string, code?: ApiError['code']) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const missing = () => new ApiError(404, '找不到请求的资源。');
const idPattern = /^[a-z0-9_-]{1,64}$/i;
const requestIdPattern = /^[a-z0-9_-]{1,128}$/i;
const loopbackAuthority = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i;
const maxJobAssets = 4;
const maxOutstandingJobs = 3;
const maxRemixCopies = 3;
const maxRemixesPerOwner = 20;
const historyPageSize = 20;
const jobHistoryStatuses = new Set(['pending', 'running', 'succeeded', 'failed']);
const maxRevisionHistory = 50;
const maxModerationInFlight = 4;
const autoReviewDeadlineMs = 30_000;
const manifestDigestPattern = /^[a-f0-9]{64}$/;
const maxUploads = 40;
const maxUploadStorage = 64 * 1024 * 1024;
const maxVideoUploads = 20;
const maxReferenceFiles = 20;
const maxVideoFrameStorage = 32 * 1024 * 1024;
const webMime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};
const publicVersion = '(games.published_version_id IS v.id AND games.unpublished_at IS NULL)';
const versionFields = `
  games.id AS game_id, v.id AS version_id, v.job_id, v.title, v.description, users.name AS author,
  v.cover_key, v.tags_json, v.instructions, v.manifest_key, v.manifest_sha256, v.protocol_version, v.object_prefix,
  games.owner_id, ${publicVersion} AS is_public, v.remix_allowed,
  CASE WHEN games.unpublished_at IS NULL THEN games.published_version_id ELSE NULL END AS published_version_id,
  CASE WHEN ${publicVersion} THEN games.published_at ELSE NULL END AS published_at,
  remix.source_game_id AS remix_source_game_id, remix.source_version_id AS remix_source_version_id,
  remix.source_title AS remix_source_title, remix.source_author AS remix_source_author,
  EXISTS (
    SELECT 1 FROM games source WHERE source.id = remix.source_game_id
      AND source.published_version_id IS NOT NULL AND source.unpublished_at IS NULL
  ) AS remix_source_available
`;
const versionFrom = `
  FROM game_versions v JOIN games ON games.id = v.game_id JOIN users ON users.id = games.owner_id
  LEFT JOIN game_remixes remix ON remix.game_id = games.id
`;
const versionSelect = `SELECT ${versionFields} ${versionFrom}`;
const discoverySelect = `
  SELECT ${versionFields},
    (SELECT count(*) FROM game_play_attempts WHERE game_id = games.id) AS play_count,
    (SELECT count(*) FROM game_likes WHERE game_id = games.id) AS like_count
  ${versionFrom}
`;

function objectUrl(row: VersionRow, key: string): string {
  const path = key.slice(row.object_prefix.length + 1).split('/').map(encodeURIComponent).join('/');
  return `/api/objects/${encodeURIComponent(row.version_id)}/${path}`;
}

function gameCard(row: VersionRow) {
  return {
    id: row.game_id,
    versionId: row.version_id,
    protocolVersion: row.protocol_version,
    title: row.title,
    description: row.description,
    author: row.author,
    coverUrl: objectUrl(row, row.cover_key),
    tags: JSON.parse(row.tags_json) as string[],
    publishedAt: row.published_at,
    instructions: row.instructions,
  };
}

function versionDetails(row: VersionRow) {
  const { remix_source_game_id, remix_source_version_id, remix_source_title, remix_source_author } = row;
  const remixSource =
    remix_source_game_id !== null && remix_source_version_id !== null &&
    remix_source_title !== null && remix_source_author !== null ? {
      gameId: remix_source_game_id,
      versionId: remix_source_version_id,
      title: remix_source_title,
      author: remix_source_author,
      available: Boolean(row.remix_source_available),
    } : undefined;
  return {
    ...gameCard(row),
    manifestUrl: objectUrl(row, row.manifest_key),
    manifestSha256: row.manifest_sha256,
    remixAllowed: Boolean(row.is_public && row.remix_allowed),
    ...(remixSource ? { remixSource } : {}),
  };
}

function discoveryCard(row: DiscoveryRow) {
  return { ...gameCard(row), playCount: row.play_count, likeCount: row.like_count };
}

function searchText(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}


function historyCursor(encoded: unknown, scope: HistoryScope): [string, string] | undefined {
  if (encoded === undefined) return undefined;
  const invalid = () => new ApiError(400, '历史分页游标无效，请重新载入历史。');
  if (typeof encoded !== 'string' || encoded.length > 512 || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw invalid();

  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!Array.isArray(data) || data.length !== 5) throw invalid();
  const [kind, gameId, status, at, id] = data;
  if (kind !== scope.kind || gameId !== scope.gameId || status !== scope.status
    || typeof at !== 'string' || at.length > 40 || !Number.isFinite(Date.parse(at))
    || typeof id !== 'string' || !idPattern.test(id)) throw invalid();
  return [at, id];
}

function nextHistoryCursor<Row extends { id: string }>(
  rows: Row[], scope: HistoryScope, getTime: (row: Row) => string,
): string | null {
  if (rows.length <= historyPageSize) return null;
  const last = rows[historyPageSize - 1];
  return Buffer.from(JSON.stringify([scope.kind, scope.gameId, scope.status, getTime(last), last.id]))
    .toString('base64url');
}

function bodyOf(request: FastifyRequest): Row {
  const body = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, '请提供 JSON 请求参数。');
  }
  return body as Row;
}

function normalizedEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function canWrite(request: FastifyRequest): boolean {
  if (request.headers['sec-fetch-site'] === 'cross-site') return false;
  const { origin, host } = request.headers;
  if (!origin) return true;
  return origin === `${request.protocol}://${host}`;
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
}

function protectObject(reply: FastifyReply): void {
  reply.header('cross-origin-resource-policy', 'same-origin');
  reply.header('content-security-policy', "default-src 'none'; sandbox");
}

export function createApp({
  dataDir, mode, webRoot, logger = true, storage = createLocalObjectStorage(dataDir),
  reviewerIds = (process.env.MODERATION_REVIEWER_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean),
  bypassAccountQuotas = false,
  moderateContent = evaluateContent,
}: Options) {
  const app = Fastify({
    logger,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
    requestTimeout: 15_000,
  });
  const db = openDatabase(dataDir);
  app.register(cookiePlugin);
  app.addHook('onClose', async () => db.close());
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
    if (!loopbackAuthority.test(request.headers.host ?? '')) {
      throw new ApiError(403, '此服务只开放给本机访问。');
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !canWrite(request)) {
      throw new ApiError(403, '请求来源无效。');
    }
  });
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url;
    if (!route?.startsWith('/api/')) return;
    const { versionId } = (request.params ?? {}) as { versionId?: string };
    request.log.info({
      route,
      statusCode: reply.statusCode,
      elapsedMs: Math.round(reply.elapsedTime),
      versionId: versionId && idPattern.test(versionId) ? versionId : undefined,
    }, 'API request');
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AccountStorageQuotaError) return reply.code(429).send({ error: error.message, code: 'STORAGE_QUOTA' });
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
    const status = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
    if (status === 413) return reply.code(413).send({ error: '上传内容超出大小限制。' });
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send({ error: '请求参数不正确。' });
    }
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    request.log.error({ code, type: error instanceof Error ? error.name : typeof error }, 'API request failed');
    return reply.code(500).send({ error: '服务暂时无法完成请求，请重试。' });
  });

  function requireUser(request: FastifyRequest): User {
    const user = getUser(db, request);
    if (!user) throw new ApiError(401, '请先登录。');
    return user;
  }

  const authLimit = new Map<string, { count: number; until: number }>();
  let authInFlight = 0;
  async function authenticate<T>(request: FastifyRequest, operation: () => Promise<T>): Promise<T> {
    const now = Date.now();
    for (const [key, bucket] of authLimit) {
      if (bucket.until <= now) authLimit.delete(key);
    }
    const bucket = authLimit.get(request.ip) ?? { count: 0, until: now + 60_000 };
    if (bucket.count >= 20 || authInFlight >= 4) {
      throw new ApiError(429, '请求过多，请稍后重试。');
    }
    bucket.count += 1;
    authLimit.set(request.ip, bucket);
    authInFlight += 1;
    try {
      return await operation();
    } finally {
      authInFlight -= 1;
    }
  }

  function requireReviewer(request: FastifyRequest): User {
    const user = requireUser(request);
    if (!reviewerIds.includes(user.id)) throw new ApiError(403, '需要内容审核员权限。');
    return user;
  }

  app.get('/api/session', async (request) => {
    const user = getUser(db, request);
    return { user, mode, canReviewContent: Boolean(user && reviewerIds.includes(user.id)) };
  });

  async function refreshStorageUsage(ownerId: string) {
    if (!bypassAccountQuotas) await refreshLegacyAccountStorage(db, storage, ownerId);
  }

  function checkStorageQuota(ownerId: string, bytes?: number) {
    if (!bypassAccountQuotas) checkAccountStorage(db, ownerId, bytes);
  }

  function checkTaskQuotas(ownerId: string, now: Date) {
    if (bypassAccountQuotas) return;
    if (!dailyTaskQuota(db, ownerId, now).remaining) {
      throw new ApiError(429, '今日生成任务额度已用完。', 'DAILY_TASK_QUOTA');
    }
    checkStorageQuota(ownerId);
  }

  app.get('/api/quotas', async (request) => {
    const user = requireUser(request);
    await refreshStorageUsage(user.id);
    const limitBytes = getAccountStorageLimit();
    const usedBytes = accountStorageUsage(db, user.id);
    return {
      daily: dailyTaskQuota(db, user.id, new Date()),
      storage: { limitBytes, usedBytes, remainingBytes: Math.max(0, limitBytes - usedBytes) },
    };
  });

  app.post('/api/register', async (request, reply) => {
    const body = bodyOf(request);
    const email = normalizedEmail(body.email);
    if (!email) throw new ApiError(400, '请输入有效的邮箱地址。');
    const password = body.password;
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      throw new ApiError(400, '密码长度需要在 8 至 128 个字符之间。');
    }
    if (body.name !== undefined && (typeof body.name !== 'string' || body.name.trim().length > 60)) {
      throw new ApiError(400, '显示名称最多可以填写 60 个字符。');
    }
    const name = (typeof body.name === 'string' && body.name.trim()) || email.split('@')[0].slice(0, 60);
    const user: User = { id: randomUUID(), email, name };
    const passwordHash = await authenticate(request, () => hashPassword(password));
    const token = withTransaction(db, () => {
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
        throw new ApiError(409, '此邮箱已经注册。');
      }
      db.prepare('INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(user.id, user.email, passwordHash, user.name, new Date().toISOString());
      return newSession(db, request, user.id);
    });
    setSessionCookie(request, reply, token);
    return reply.code(201).send({ user });
  });

  app.post('/api/login', async (request, reply) => {
    const body = bodyOf(request);
    const email = normalizedEmail(body.email);
    const password = typeof body.password === 'string' && body.password.length <= 128 ? body.password : '';
    const record = db.prepare('SELECT id, email, name, password_hash FROM users WHERE email = ?')
      .get(email ?? '') as (User & { password_hash: string | null }) | undefined;
    const valid = await authenticate(request, () => verifyPassword(password, record?.password_hash));
    if (!valid || !record) throw new ApiError(401, '邮箱或密码不正确。');
    const user: User = { id: record.id, email: record.email, name: record.name };
    const token = withTransaction(db, () => newSession(db, request, user.id));
    setSessionCookie(request, reply, token);
    return { user };
  });

  app.post('/api/logout', async (request, reply) => {
    revokeSession(db, request);
    clearSessionCookie(request, reply);
    return reply.code(204).send();
  });

  function checkUploadQuota(ownerId: string, bytes: number) {
    const quota = db.prepare('SELECT count(*) AS count, coalesce(sum(size_bytes), 0) AS bytes FROM assets WHERE owner_id = ?')
      .get(ownerId) as { count: number; bytes: number };
    if (quota.count >= maxUploads || quota.bytes + bytes > maxUploadStorage) {
      throw new ApiError(429, '素材库已达到上传配额。', 'STORAGE_QUOTA');
    }
  }

  let uploadsInFlight = 0;
  app.post('/api/assets', { bodyLimit: imageRequestLimit }, async (request, reply) => {
    const owner = requireUser(request);
    const { name, mime, data } = bodyOf(request);
    if (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > 128) {
      throw new ApiError(400, '请提供不超过 128 个字符的文件名。');
    }
    if (typeof mime !== 'string' || !['image/png', 'image/jpeg', 'image/webp'].includes(mime) || typeof data !== 'string') {
      throw new ApiError(400, '请上传 PNG、JPEG 或 WebP 图片。');
    }
    if (data.length > 4 * Math.ceil(maxImageBytes / 3)) throw new ApiError(413, '单张图片不能超过 4 MB。');
    checkUploadQuota(owner.id, 0);
    if (uploadsInFlight >= 4) throw new ApiError(429, '上传请求过多，请稍后重试。');
    uploadsInFlight += 1;
    try {
      await refreshStorageUsage(owner.id);
      checkStorageQuota(owner.id);
      const image = await normalizeImage(data, mime);
      if (!image) throw new ApiError(400, '图片格式、大小或像素不符合要求。');
      const asset = { id: randomUUID(), name: name.trim(), mime: 'image/webp', width: image.width, height: image.height };
      const key = `uploads/${owner.id}/${asset.id}.webp`;
      checkStorageQuota(owner.id, image.bytes.byteLength);
      await storage.write(key, image.bytes);
      try {
        withTransaction(db, () => {
          checkUploadQuota(owner.id, image.bytes.byteLength);
          checkStorageQuota(owner.id, image.bytes.byteLength);
          db.prepare(`
            INSERT INTO assets (id, owner_id, name, object_key, mime, width, height, size_bytes, sha256, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(asset.id, owner.id, asset.name, key, asset.mime, asset.width, asset.height, image.bytes.byteLength,
            createHash('sha256').update(image.bytes).digest('hex'), new Date().toISOString());
        });
      } catch (error) {
        await storage.remove(key).catch(() => undefined);
        throw error;
      }
      return reply.code(201).send(asset);
    } finally {
      uploadsInFlight -= 1;
    }
  });

  app.get<{ Params: { assetId: string } }>('/api/assets/:assetId', async (request, reply) => {
    const user = requireUser(request);
    const asset = db.prepare('SELECT object_key FROM assets WHERE id = ? AND owner_id = ?')
      .get(request.params.assetId, user.id) as { object_key: string } | undefined;
    if (!asset) throw missing();
    const bytes = await loadObject(asset.object_key);
    protectObject(reply);
    return reply.header('cache-control', 'private, no-store').type('image/webp').send(bytes);
  });

  function checkVideoQuota(ownerId: string, bytes: number) {
    const quota = db.prepare('SELECT count(*) AS count, coalesce(sum(size_bytes), 0) AS bytes FROM videos WHERE owner_id = ?')
      .get(ownerId) as { count: number; bytes: number };
    if (quota.count >= maxVideoUploads || quota.bytes + bytes > maxVideoFrameStorage) {
      throw new ApiError(429, '参考视频已达到上传配额。', 'STORAGE_QUOTA');
    }
  }

  const activeVideoUploads = new Set<FastifyRequest>();
  async function releaseVideoUpload(request: FastifyRequest) {
    activeVideoUploads.delete(request);
  }

  app.post('/api/videos', {
    bodyLimit: videoRequestLimit,
    onRequest: async (request) => {
      const owner = requireUser(request);
      if (mode !== 'live') throw new ApiError(400, '参考视频需要真实模型模式。');
      checkVideoQuota(owner.id, 0);
      if (activeVideoUploads.size >= 2) throw new ApiError(429, '视频上传请求过多，请稍后重试。');
      activeVideoUploads.add(request);
    },
    onResponse: releaseVideoUpload,
    onTimeout: releaseVideoUpload,
    onRequestAbort: releaseVideoUpload,
  }, async (request, reply) => {
    const owner = requireUser(request);
    const { name, mime, data } = bodyOf(request);
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 128) {
      throw new ApiError(400, '请提供不超过 128 个字符的文件名。');
    }
    if (!isVideoMime(mime) || typeof data !== 'string') {
      throw new ApiError(400, '请上传 MP4、WebM 或 MOV 视频。');
    }
    if (data.length > 4 * Math.ceil(maxVideoBytes / 3)) throw new ApiError(413, '参考视频不能超过 24 MB。');
    await refreshStorageUsage(owner.id);
    checkStorageQuota(owner.id);
    const video = await extractVideoFrames(data, mime).catch((error: unknown) => {
      if (!(error instanceof VideoDecoderError)) throw error;
      throw new ApiError(error.kind === 'busy' ? 429 : error.kind === 'unavailable' ? 503 : 422, error.message);
    });
    if (!video) throw new ApiError(400, '视频无法读取，或格式、大小、时长、分辨率超出限制。请上传 30 秒以内的短片。');
    const id = randomUUID();
    const frames: StoredVideoFrame[] = video.frames.map((frame, index) => ({
      atMs: frame.atMs,
      key: `videos/${owner.id}/${id}/${index}.webp`,
      sha256: createHash('sha256').update(frame.bytes).digest('hex'),
      sizeBytes: frame.bytes.length,
    }));
    const sizeBytes = frames.reduce((sum, frame) => sum + frame.sizeBytes, 0);
    checkStorageQuota(owner.id, sizeBytes);
    try {
      for (const [index, frame] of frames.entries()) {
        await storage.write(frame.key, video.frames[index].bytes);
      }
      withTransaction(db, () => {
        checkVideoQuota(owner.id, sizeBytes);
        checkStorageQuota(owner.id, sizeBytes);
        db.prepare(`
          INSERT INTO videos (id, owner_id, name, mime, duration_ms, size_bytes, frames_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, owner.id, name.trim(), mime, video.durationMs, sizeBytes, JSON.stringify(frames), new Date().toISOString());
      });
    } catch (error) {
      await Promise.allSettled(frames.map(frame => storage.remove(frame.key)));
      throw error;
    }
    return reply.code(201).send({ id, name: name.trim(), mime, durationMs: video.durationMs, frameCount: frames.length });
  });

  function getOwnedVideo(id: string, ownerId: string) {
    const row = db.prepare('SELECT id, name, mime, duration_ms, frames_json FROM videos WHERE id = ? AND owner_id = ?')
      .get(id, ownerId) as VideoRow | undefined;
    if (!row) throw missing();
    return { row, frames: JSON.parse(row.frames_json) as StoredVideoFrame[] };
  }

  app.get<{ Params: { id: string } }>('/api/videos/:id', async (request, reply) => {
    const { row, frames } = getOwnedVideo(request.params.id, requireUser(request).id);
    return reply.header('cache-control', 'private, no-store').send({
      id: row.id, name: row.name, mime: row.mime, durationMs: row.duration_ms, frameCount: frames.length,
    });
  });

  app.get<{ Params: { id: string } }>('/api/videos/:id/poster', async (request, reply) => {
    const { frames } = getOwnedVideo(request.params.id, requireUser(request).id);
    const first = frames[0];
    const bytes = await loadObject(first.key);
    if (bytes.length !== first.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== first.sha256) {
      throw new ApiError(500, '参考视频预览图校验失败。');
    }
    protectObject(reply);
    return reply.header('cache-control', 'private, no-store').type('image/webp').send(bytes);
  });

  app.post('/api/files', async (request, reply) => {
    const owner = requireUser(request);
    if (mode !== 'live') throw new ApiError(400, '参考文件需要真实模型模式。');
    const { name, data } = bodyOf(request);
    const file = readReferenceFile(name, data);
    if (!file.ok) {
      if (file.tooLarge) throw new ApiError(413, '参考文件不能超过 16 KiB。');
      throw new ApiError(400, '请选择内容非空的 UTF-8 TXT、Markdown、JSON 或 CSV 文件。');
    }
    await refreshStorageUsage(owner.id);
    const id = randomUUID();
    withTransaction(db, () => {
      checkStorageQuota(owner.id, file.sizeBytes);
      const quota = db.prepare('SELECT count(*) AS count FROM reference_files WHERE owner_id = ?')
        .get(owner.id) as { count: number };
      if (quota.count >= maxReferenceFiles) throw new ApiError(429, '参考文件已达到上传配额。', 'STORAGE_QUOTA');
      db.prepare(`
        INSERT INTO reference_files (id, owner_id, name, format, size_bytes, content, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, owner.id, file.name, file.format, file.sizeBytes, file.text, new Date().toISOString());
    });
    return reply.header('cache-control', 'private, no-store').code(201).send({
      id, name: file.name, format: file.format, sizeBytes: file.sizeBytes,
    });
  });

  app.get<{ Params: { id: string } }>('/api/files/:id', async (request, reply) => {
    const owner = requireUser(request);
    const metadata = db.prepare('SELECT id, name, format, size_bytes AS sizeBytes FROM reference_files WHERE id = ? AND owner_id = ?')
      .get(request.params.id, owner.id);
    if (!metadata) throw missing();
    return reply.header('cache-control', 'private, no-store').send(metadata);
  });

  function assetIdsForJob(jobId: string): string[] {
    return db.prepare('SELECT asset_id FROM job_assets WHERE job_id = ? ORDER BY position, asset_id')
      .all(jobId).map((row) => row.asset_id as string);
  }

  function jobForRequest(ownerId: string, requestId: string) {
    return db.prepare(`
      SELECT id, game_id, status, prompt, protocol_version, video_id, file_id, base_version_id, feedback,
        EXISTS (
          SELECT 1 FROM game_remixes WHERE game_id = generation_jobs.game_id AND initial_version_id = generation_jobs.version_id
        ) AS is_remix_origin
      FROM generation_jobs WHERE owner_id = ? AND request_id = ?
    `).get(ownerId, requestId) as IdempotentJob | undefined;
  }

  function checkOutstandingJobs(ownerId: string) {
    const outstanding = db.prepare("SELECT count(*) AS count FROM generation_jobs WHERE owner_id = ? AND mode = ? AND status IN ('pending', 'running')")
      .get(ownerId, mode) as { count: number };
    if (outstanding.count >= maxOutstandingJobs) {
      throw new ApiError(429, '当前有多个生成任务，请等到其中一个完成。');
    }
  }

  function canRetryJob(job: RetryableJob) {
    return job.status === 'failed' && job.mode === mode && job.retryable === 1 && job.manually_resumed === 0;
  }

  app.post('/api/jobs', async (request, reply) => {
    const user = requireUser(request);
    const { prompt: input, assetIds, gameId, requestId, protocolVersion = PROTOCOL_VERSION, videoId = null, fileId = null } = bodyOf(request);
    if (protocolVersion !== PROTOCOL_VERSION && protocolVersion !== PROTOCOL_3D_VERSION) {
      throw new ApiError(400, '此生成协议暂不受支持。');
    }
    const prompt = typeof input === 'string' ? input.trim() : '';
    if (!prompt || prompt.length > 4000) throw new ApiError(400, '请填写 1 至 4000 个字符的游戏创意。');
    if (!Array.isArray(assetIds) || assetIds.length > maxJobAssets || new Set(assetIds).size !== assetIds.length
      || !assetIds.every((id: unknown) => typeof id === 'string' && idPattern.test(id))) {
      throw new ApiError(400, '每个任务最多可以引用 4 张不同的图片。');
    }
    if (gameId !== undefined && (typeof gameId !== 'string' || !idPattern.test(gameId))) {
      throw new ApiError(400, '游戏编号无效。');
    }
    if (videoId !== null && (typeof videoId !== 'string' || !idPattern.test(videoId))) {
      throw new ApiError(400, '参考视频编号无效。');
    }
    if (videoId !== null && mode !== 'live') throw new ApiError(400, '参考视频需要真实模型模式。');
    if (fileId !== null && (typeof fileId !== 'string' || !idPattern.test(fileId))) {
      throw new ApiError(400, '参考文件编号无效。');
    }
    if (fileId !== null && mode !== 'live') throw new ApiError(400, '参考文件需要真实模型模式。');
    if (requestId !== undefined && (typeof requestId !== 'string' || !requestIdPattern.test(requestId))) {
      throw new ApiError(400, '请求编号无效。');
    }
    if (!requestId || !jobForRequest(user.id, requestId)) await refreshStorageUsage(user.id);
    const response = withTransaction(db, () => {
      if (requestId) {
        const previous = jobForRequest(user.id, requestId);
        if (previous) {
          const previousAssets = assetIdsForJob(previous.id);
          if (previous.is_remix_origin || previous.base_version_id !== null || previous.prompt !== prompt || previous.protocol_version !== protocolVersion || previous.video_id !== videoId || previous.file_id !== fileId
            || (gameId && previous.game_id !== gameId)
            || previousAssets.length !== assetIds.length || previousAssets.some((id, index) => id !== assetIds[index])) {
            throw new ApiError(409, '此请求编号已被其他生成内容使用。');
          }
          return { id: previous.id, gameId: previous.game_id, status: previous.status };
        }
      }
      if (gameId && !db.prepare('SELECT 1 FROM games WHERE id = ? AND owner_id = ?').get(gameId, user.id)) {
        throw missing();
      }
      checkOutstandingJobs(user.id);
      const ownedAsset = db.prepare('SELECT 1 FROM assets WHERE id = ? AND owner_id = ?');
      if (assetIds.some((id) => !ownedAsset.get(id, user.id))) {
        throw new ApiError(400, '部分素材无法用于此任务。');
      }
      if (videoId && !db.prepare('SELECT 1 FROM videos WHERE id = ? AND owner_id = ?').get(videoId, user.id)) {
        throw new ApiError(400, '参考视频无法用于此任务。');
      }
      if (fileId && !db.prepare('SELECT 1 FROM reference_files WHERE id = ? AND owner_id = ?').get(fileId, user.id)) {
        throw new ApiError(400, '参考文件无法用于此任务。');
      }
      const id = randomUUID();
      const targetGameId = gameId ?? randomUUID();
      const acceptedAt = new Date();
      checkTaskQuotas(user.id, acceptedAt);
      const now = acceptedAt.toISOString();
      if (!gameId) db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run(targetGameId, user.id, now);
      db.prepare(`
        INSERT INTO generation_jobs (id, game_id, owner_id, prompt, mode, protocol_version, video_id, file_id, request_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, targetGameId, user.id, prompt, mode, protocolVersion, videoId, fileId, requestId ?? null, now, now);
      const addAsset = db.prepare('INSERT INTO job_assets (job_id, asset_id, position) VALUES (?, ?, ?)');
      assetIds.forEach((assetId, position) => addAsset.run(id, assetId, position));
      return { id, gameId: targetGameId, status: 'pending' };
    });
    return reply.code(202).send(response);
  });

  app.get<{ Params: { id: string } }>('/api/jobs/:id', async (request) => {
    const user = requireUser(request);
    const job = db.prepare('SELECT * FROM generation_jobs WHERE id = ? AND owner_id = ?')
      .get(request.params.id, user.id) as JobRow | undefined;
    if (!job) throw missing();
    const logs = db.prepare('SELECT role, step, status, summary, created_at AS at FROM agent_steps WHERE job_id = ? ORDER BY attempt, sequence')
      .all(job.id);
    return {
      id: job.id, gameId: job.game_id, status: job.status, step: job.step, mode: job.mode, prompt: job.prompt,
      protocolVersion: job.protocol_version, videoId: job.video_id,
      ...(job.file_id ? { fileId: job.file_id } : {}),
      versionId: job.version_id, error: job.error, canRetry: canRetryJob(job), assetIds: assetIdsForJob(job.id), logs,
      usage: readJobUsage(db, user.id, job.id),
    };
  });

  app.post<{ Params: { id: string } }>('/api/jobs/:id/retry', async (request, reply) => {
    const user = requireUser(request);
    const findJob = db.prepare('SELECT * FROM generation_jobs WHERE id = ? AND owner_id = ?');
    const current = findJob.get(request.params.id, user.id) as JobRow | undefined;
    if (!current) throw missing();
    if (current.manually_resumed === 0) {
      if (!canRetryJob(current)) throw new ApiError(409, '此任务当前无法继续生成。');
      await refreshStorageUsage(user.id);
    }
    const result = withTransaction(db, () => {
      const job = findJob.get(request.params.id, user.id) as JobRow | undefined;
      if (!job) throw missing();
      if (job.manually_resumed === 1) return { job, queued: false };
      if (!canRetryJob(job)) throw new ApiError(409, '此任务当前无法继续生成。');

      checkOutstandingJobs(user.id);
      const acceptedAt = new Date();
      checkTaskQuotas(user.id, acceptedAt);
      const now = acceptedAt.toISOString();
      db.prepare(`
        UPDATE generation_jobs
        SET status = 'pending', step = 'queued', error = NULL, retryable = 0, manually_resumed = 1,
            manually_resumed_at = ?, coding_calls = 0, automatic_retries = 0, updated_at = ?
        WHERE id = ?
      `).run(now, now, job.id);
      return { job, queued: true };
    });
    const { job, queued } = result;
    return reply.code(queued ? 202 : 200).send({ id: job.id, gameId: job.game_id, status: queued ? 'pending' : job.status });
  });

  app.get('/api/mine', async (request) => {
    const user = requireUser(request);
    const rows = db.prepare(`
      SELECT g.id, coalesce(v.title, '未命名游戏') AS title, coalesce(j.prompt, '') AS prompt,
        j.id AS latestJobId, j.protocol_version AS protocolVersion, j.video_id AS videoId, j.file_id AS fileId,
        v.id AS latestVersionId,
        CASE WHEN g.unpublished_at IS NULL THEN g.published_version_id ELSE NULL END AS publishedVersionId,
        (SELECT json_group_array(asset_id ORDER BY position, asset_id) FROM job_assets WHERE job_id = j.id) AS assetIds
      FROM games g
      LEFT JOIN generation_jobs j ON j.id = (
        SELECT id FROM generation_jobs WHERE game_id = g.id ORDER BY created_at DESC, rowid DESC LIMIT 1
      )
      LEFT JOIN game_versions v ON v.id = (
        SELECT id FROM game_versions WHERE game_id = g.id ORDER BY validated_at DESC, rowid DESC LIMIT 1
      )
      WHERE g.owner_id = ?
      ORDER BY coalesce(j.created_at, g.created_at) DESC, g.rowid DESC
    `).all(user.id);
    return {
      games: rows.map(({ fileId, ...row }) => ({
        ...row,
        ...(fileId ? { fileId } : {}),
        assetIds: JSON.parse(row.assetIds as string) as string[],
      })),
      usage: readJobUsage(db, user.id),
    };
  });


  function requireHistoryGame(gameId: string, ownerId: string): HistoryGame {
    const game = db.prepare(`
      SELECT g.id, coalesce((
        SELECT title FROM game_versions WHERE game_id = g.id ORDER BY validated_at DESC, rowid DESC LIMIT 1
      ), '未命名游戏') AS title,
        CASE WHEN g.unpublished_at IS NULL THEN g.published_version_id ELSE NULL END AS publishedVersionId
      FROM games g WHERE g.id = ? AND g.owner_id = ?
    `).get(gameId, ownerId) as HistoryGame | undefined;
    if (!game) throw missing();
    return game;
  }

  app.get<{ Params: { gameId: string }; Querystring: HistoryQuery }>('/api/mine/:gameId/jobs', async (request) => {
    const user = requireUser(request);
    const game = requireHistoryGame(request.params.gameId, user.id);
    const { status, cursor: encoded } = request.query;
    if (status !== undefined && (typeof status !== 'string' || !jobHistoryStatuses.has(status))) {
      throw new ApiError(400, '任务状态筛选无效。');
    }
    const scope: HistoryScope = { kind: 'jobs', gameId: game.id, status: status ?? null };
    const cursor = historyCursor(encoded, scope);
    const rows = db.prepare(`
      SELECT id, status, step, mode, created_at, updated_at, version_id, base_version_id, error, retryable, manually_resumed
      FROM generation_jobs WHERE game_id = ? AND owner_id = ?
        ${status ? 'AND status = ?' : ''}
        ${cursor ? 'AND (created_at, id) < (?, ?)' : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(game.id, user.id, ...(status ? [status] : []), ...(cursor ?? []), historyPageSize + 1) as JobHistoryRow[];
    return {
      game,
      jobs: rows.slice(0, historyPageSize).map((row) => ({
        id: row.id, status: row.status, step: row.step, createdAt: row.created_at, updatedAt: row.updated_at,
        versionId: row.version_id, baseVersionId: row.base_version_id, error: row.error, canRetry: canRetryJob(row),
      })),
      nextCursor: nextHistoryCursor(rows, scope, row => row.created_at),
    };
  });

  app.get<{ Params: { gameId: string }; Querystring: Pick<HistoryQuery, 'cursor'> }>('/api/mine/:gameId/versions', async (request) => {
    const user = requireUser(request);
    const game = requireHistoryGame(request.params.gameId, user.id);
    const scope: HistoryScope = { kind: 'versions', gameId: game.id, status: null };
    const cursor = historyCursor(request.query.cursor, scope);
    const rows = db.prepare(`
      SELECT id, title, validated_at, job_id, protocol_version
      FROM game_versions WHERE game_id = ? ${cursor ? 'AND (validated_at, id) < (?, ?)' : ''}
      ORDER BY validated_at DESC, id DESC LIMIT ?
    `).all(game.id, ...(cursor ?? []), historyPageSize + 1) as VersionHistoryRow[];
    return {
      game,
      versions: rows.slice(0, historyPageSize).map((row) => ({
        id: row.id, title: row.title, validatedAt: row.validated_at, jobId: row.job_id,
        protocolVersion: row.protocol_version, published: game.publishedVersionId === row.id,
      })),
      nextCursor: nextHistoryCursor(rows, scope, row => row.validated_at),
    };
  });

  function playerActions(gameId: string, userId: string | undefined) {
    if (!userId) return { liked: false, favorited: false };
    const flags = db.prepare(`
      SELECT EXISTS(SELECT 1 FROM game_likes WHERE game_id = ? AND user_id = ?) AS liked,
        EXISTS(SELECT 1 FROM game_favorites WHERE user_id = ? AND game_id = ?) AS favorited
    `).get(gameId, userId, userId, gameId) as { liked: number; favorited: number };
    return { liked: Boolean(flags.liked), favorited: Boolean(flags.favorited) };
  }

  app.get<{ Querystring: DiscoveryQuery }>('/api/games', async (request) => {
    const { q, favorites } = request.query;
    if ((q !== undefined && (typeof q !== 'string' || q.trim().length > 120)) ||
      (favorites !== undefined && favorites !== '1')) {
      throw new ApiError(400, '游戏搜索参数无效。');
    }
    const keyword = typeof q === 'string' ? searchText(q.trim()) : '';
    const favoriteOwner = favorites === '1' ? requireUser(request).id : undefined;
    const favoriteFilter = favoriteOwner === undefined ? '' : `
      AND EXISTS (SELECT 1 FROM game_favorites WHERE game_id = games.id AND user_id = ?)
    `;
    const rows = db.prepare(`
      ${discoverySelect} WHERE ${publicVersion} ${favoriteFilter} ORDER BY games.published_at DESC, games.id
    `).all(...(favoriteOwner === undefined ? [] : [favoriteOwner])) as DiscoveryRow[];
    const games = rows.map(discoveryCard);
    if (!keyword) return { games };
    return {
      games: games.filter(game => [game.title, game.description, game.author, ...game.tags]
        .some(value => searchText(value).includes(keyword))),
    };
  });

  app.get<{ Params: { gameId: string } }>('/api/games/:gameId', async (request) => {
    const row = db.prepare(`${discoverySelect} WHERE ${publicVersion} AND games.id = ?`)
      .get(request.params.gameId) as DiscoveryRow | undefined;
    if (!row) throw missing();
    const user = getUser(db, request);
    return {
      ...versionDetails(row), playCount: row.play_count, likeCount: row.like_count,
      ...playerActions(row.game_id, user?.id),
    };
  });

  function findRemixRequest(ownerId: string, requestId: string, gameId: string, sourceVersionId: string) {
    const existing = db.prepare(`
      SELECT j.game_id, j.version_id, r.source_game_id, r.source_version_id
      FROM generation_jobs j
      LEFT JOIN game_remixes r ON r.game_id = j.game_id AND r.initial_version_id = j.version_id
      WHERE j.owner_id = ? AND j.request_id = ?
    `).get(ownerId, requestId) as RemixRequestRow | undefined;
    if (!existing) return undefined;
    if (existing.source_game_id !== gameId || existing.source_version_id !== sourceVersionId || !existing.version_id) {
      throw new ApiError(409, '此请求编号已被其他生成内容使用。');
    }
    return { gameId: existing.game_id, versionId: existing.version_id };
  }

  function requireRemixableVersion(gameId: string, sourceVersionId: string) {
    const source = db.prepare(`${versionSelect} WHERE ${publicVersion} AND games.id = ?`)
      .get(gameId) as VersionRow | undefined;
    if (!source) throw missing();
    if (source.version_id !== sourceVersionId) throw new ApiError(409, '公开版本已更新，请刷新详情后再试。');
    if (!source.remix_allowed) throw new ApiError(409, '作者未开放此版本的 Remix。');
    return source;
  }

  function requireRemixCapacity(ownerId: string) {
    const { count } = db.prepare(`
      SELECT count(*) AS count FROM games JOIN game_remixes ON game_remixes.game_id = games.id
      WHERE games.owner_id = ?
    `).get(ownerId) as { count: number };
    if (count >= maxRemixesPerOwner) throw new ApiError(429, '已达到每个账号 20 份 Remix 作品的上限。');
  }

  let remixCopiesInFlight = 0;
  app.post<{ Params: { gameId: string } }>('/api/games/:gameId/remix', async (request, reply) => {
    const user = requireUser(request);
    const sourceGameId = request.params.gameId;
    const { sourceVersionId, requestId } = bodyOf(request);
    if (!idPattern.test(sourceGameId) || typeof sourceVersionId !== 'string' || !idPattern.test(sourceVersionId)
      || typeof requestId !== 'string' || !requestIdPattern.test(requestId)) {
      throw new ApiError(400, '游戏、版本或请求编号无效。');
    }
    const replay = findRemixRequest(user.id, requestId, sourceGameId, sourceVersionId);
    if (replay) return reply.send(replay);
    const source = requireRemixableVersion(sourceGameId, sourceVersionId);
    requireRemixCapacity(user.id);
    if (remixCopiesInFlight >= maxRemixCopies) throw new ApiError(429, '正在处理多个 Remix，请稍后再试。');

    const gameId = randomUUID();
    const versionId = randomUUID();
    const jobId = randomUUID();
    remixCopiesInFlight += 1;
    try {
      await refreshStorageUsage(user.id);
      const bundle = await copyRemixBundle(storage, source, { gameId, versionId },
        bytes => checkStorageQuota(user.id, bytes));
      let attached = false;
      try {
        const result = withTransaction(db, () => {
          const previous = findRemixRequest(user.id, requestId, sourceGameId, sourceVersionId);
          if (previous) return { result: previous, created: false };
          const original = requireRemixableVersion(sourceGameId, sourceVersionId);
          requireRemixCapacity(user.id);
          checkStorageQuota(user.id, bundle.storageBytes);
          const now = new Date().toISOString();
          const prompt = [original.title, original.description, original.instructions].filter(Boolean).join('\n').slice(0, 4000);
          db.prepare('INSERT INTO games (id, owner_id, created_at) VALUES (?, ?, ?)').run(gameId, user.id, now);
          db.prepare(`
            INSERT INTO generation_jobs (
              id, game_id, owner_id, prompt, mode, protocol_version, request_id, status, step, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'succeeded', 'ready', ?, ?)
          `).run(jobId, gameId, user.id, prompt, mode, original.protocol_version, requestId, now, now);
          db.prepare(`
            INSERT INTO game_versions (
              id, game_id, job_id, object_prefix, manifest_key, manifest_sha256, protocol_version,
              title, description, cover_key, tags_json, instructions, validated_at, storage_bytes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(versionId, gameId, jobId, bundle.objectPrefix, bundle.manifestKey, bundle.manifestSha256,
            original.protocol_version, original.title, original.description, bundle.coverKey, original.tags_json, original.instructions, now,
            bundle.storageBytes);
          db.prepare('UPDATE generation_jobs SET version_id = ? WHERE id = ?').run(versionId, jobId);
          db.prepare(`
            INSERT INTO game_remixes (game_id, initial_version_id, source_game_id, source_version_id, source_title, source_author)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(gameId, versionId, sourceGameId, sourceVersionId, original.title, original.author);
          return { result: { gameId, versionId }, created: true };
        });
        attached = result.created;
        return reply.code(result.created ? 201 : 200).send(result.result);
      } finally {
        if (!attached) {
          await bundle.discard().catch(() => request.log.warn({ versionId }, 'Remix cleanup failed'));
        }
      }
    } catch (error) {
      if (error instanceof AccountStorageQuotaError) {
        // A concurrent copy can commit this request before the prewrite quota check.
        const previous = findRemixRequest(user.id, requestId, sourceGameId, sourceVersionId);
        if (previous) return reply.send(previous);
      }
      throw error;
    } finally {
      remixCopiesInFlight -= 1;
    }
  });

  function updatePlayerAction(request: FastifyRequest<{ Params: { gameId: string } }>, table: 'game_likes' | 'game_favorites') {
    const user = requireUser(request);
    const { gameId } = request.params;
    const { enabled } = bodyOf(request);
    if (typeof enabled !== 'boolean') throw new ApiError(400, '请提供布尔类型的 enabled。');
    return withTransaction(db, () => {
      const game = db.prepare('SELECT id FROM games WHERE id = ? AND published_version_id IS NOT NULL AND unpublished_at IS NULL').get(gameId);
      if (!game) throw missing();
      if (enabled) {
        db.prepare(`INSERT INTO ${table} (game_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING`).run(gameId, user.id);
      } else {
        db.prepare(`DELETE FROM ${table} WHERE game_id = ? AND user_id = ?`).run(gameId, user.id);
      }
      const { likeCount } = db.prepare('SELECT count(*) AS likeCount FROM game_likes WHERE game_id = ?')
        .get(gameId) as { likeCount: number };
      return { likeCount, ...playerActions(gameId, user.id) };
    });
  }

  app.post<{ Params: { gameId: string } }>('/api/games/:gameId/like', async (request) =>
    updatePlayerAction(request, 'game_likes'));

  app.post<{ Params: { gameId: string } }>('/api/games/:gameId/favorite', async (request) =>
    updatePlayerAction(request, 'game_favorites'));

  function findVersion(versionId: string): VersionRow | undefined {
    return db.prepare(`${versionSelect} WHERE v.id = ?`).get(versionId) as VersionRow | undefined;
  }

  function requireOwnedVersion(versionId: string, ownerId: string) {
    const row = findVersion(versionId);
    if (!row || row.owner_id !== ownerId) throw missing();
    return row;
  }

  function findReview(versionId: string): ReviewRow | undefined {
    return db.prepare('SELECT * FROM publication_reviews WHERE version_id = ?').get(versionId) as ReviewRow | undefined;
  }

  function canReviewVersion(row: VersionRow, review: ReviewRow | undefined, user: User | null): boolean {
    return Boolean(user && user.id !== row.owner_id && reviewerIds.includes(user.id) &&
      review?.status === 'pending_review' && (review.auto_deadline ?? 0) <= Date.now());
  }

  function reviewReason(review: ReviewRow): string {
    return review.auto_deadline !== null && review.auto_deadline <= Date.now()
      ? '自动审核已超时，需要人工复核。'
      : review.reason;
  }

  function reviewDetails(review: ReviewRow) {
    return {
      status: review.status,
      reason: reviewReason(review),
      manifestSha256: review.manifest_sha256,
      files: JSON.parse(review.files_json) as ReviewFile[],
      submittedAt: review.submitted_at,
      reviewedAt: review.reviewed_at,
    };
  }

  app.get<{ Params: { versionId: string } }>('/api/versions/:versionId', async (request) => {
    const user = requireUser(request);
    const row = findVersion(request.params.versionId);
    if (!row) throw missing();
    const review = findReview(row.version_id);
    const reviewOnly = user.id !== row.owner_id;
    if (reviewOnly && !canReviewVersion(row, review, user)) throw missing();
    return {
      ...versionDetails(row), publishedVersionId: row.published_version_id, reviewOnly,
      moderation: review ? reviewDetails(review) : null,
    };
  });

  app.get<{ Params: { versionId: string } }>('/api/versions/:versionId/revisions', async (request) => {
    const user = requireUser(request);
    const base = requireOwnedVersion(request.params.versionId, user.id);
    const rows = db.prepare(`
      SELECT id, base_version_id, feedback, status, step, version_id, error, mode, retryable, manually_resumed, created_at
      FROM generation_jobs WHERE game_id = ? AND owner_id = ? AND base_version_id IS NOT NULL
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(base.game_id, user.id, maxRevisionHistory) as RevisionRow[];
    return { revisions: rows.reverse().map(job => ({
      id: job.id, baseVersionId: job.base_version_id, feedback: job.feedback, status: job.status, step: job.step,
      versionId: job.version_id, error: job.error, canRetry: canRetryJob(job), createdAt: job.created_at,
    })) };
  });

  app.post<{ Params: { versionId: string } }>('/api/versions/:versionId/revisions', async (request, reply) => {
    const user = requireUser(request);
    const { feedback: input, requestId } = bodyOf(request);
    const feedback = typeof input === 'string' ? input.trim() : '';
    requireOwnedVersion(request.params.versionId, user.id);
    if (mode !== 'live') throw new ApiError(400, '根据试玩反馈修改游戏需要真实模型模式。');
    if (!feedback || feedback.length > 4000) throw new ApiError(400, '请填写 1 至 4000 个字符的试玩反馈。');
    if (requestId !== undefined && (typeof requestId !== 'string' || !requestIdPattern.test(requestId))) {
      throw new ApiError(400, '请求编号无效。');
    }
    if (!requestId || !jobForRequest(user.id, requestId)) await refreshStorageUsage(user.id);
    const response = withTransaction(db, () => {
      const base = requireOwnedVersion(request.params.versionId, user.id);
      if (requestId) {
        const previous = jobForRequest(user.id, requestId);
        if (previous) {
          if (previous.base_version_id !== base.version_id || previous.feedback !== feedback) {
            throw new ApiError(409, '此请求编号已被其他生成内容使用。');
          }
          return { id: previous.id, gameId: previous.game_id, status: previous.status };
        }
      }

      checkOutstandingJobs(user.id);
      const origin = base.job_id ? db.prepare(`
        SELECT j.prompt,
          (SELECT id FROM videos WHERE id = j.video_id AND owner_id = j.owner_id) AS video_id,
          (SELECT id FROM reference_files WHERE id = j.file_id AND owner_id = j.owner_id) AS file_id
        FROM generation_jobs j WHERE j.id = ? AND j.game_id = ? AND j.owner_id = ?
      `).get(base.job_id, base.game_id, user.id) as Pick<JobRow, 'prompt' | 'video_id' | 'file_id'> | undefined : undefined;
      const prompt = origin?.prompt ?? [base.title, base.description, base.instructions].filter(Boolean).join('\n').slice(0, 4000);
      const id = randomUUID();
      const acceptedAt = new Date();
      checkTaskQuotas(user.id, acceptedAt);
      const now = acceptedAt.toISOString();
      db.prepare(`
        INSERT INTO generation_jobs (
          id, game_id, owner_id, prompt, mode, protocol_version, video_id, file_id, base_version_id, feedback, request_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, base.game_id, user.id, prompt, mode, base.protocol_version, origin?.video_id ?? null, origin?.file_id ?? null,
        base.version_id, feedback, requestId ?? null, now, now);
      if (origin && base.job_id) {
        db.prepare(`
          INSERT INTO job_assets (job_id, asset_id, position, purpose)
          SELECT ?, j.asset_id, j.position, j.purpose
          FROM job_assets j JOIN assets a ON a.id = j.asset_id AND a.owner_id = ?
          WHERE j.job_id = ?
        `).run(id, user.id, base.job_id);
      }
      return { id, gameId: base.game_id, status: 'pending' };
    });
    return reply.code(202).send(response);
  });

  function publicationResult(row: VersionRow, result: ModerationResult = { status: 'approved', reason: '' }) {
    return { gameId: row.game_id, versionId: row.version_id, status: result.status, reason: result.reason };
  }

  function existingPublication(row: VersionRow, review: ReviewRow | undefined) {
    if (row.is_public) return publicationResult(row, review);
    return review && review.status !== 'approved' &&
      publicationResult(row, { status: review.status, reason: reviewReason(review) });
  }

  function fileSnapshot(files: ModerationInput['files']): string {
    return JSON.stringify(files.map(({ path, sha256 }) => ({ path, sha256 }))
      .sort((left, right) => left.path.localeCompare(right.path)));
  }

  async function reviewFileContents(row: VersionRow, request: FastifyRequest) {
    try {
      if (row.object_prefix !== 'games/' + row.game_id + '/versions/' + row.version_id ||
          row.manifest_key !== row.object_prefix + '/manifest.json') {
        throw new Error('Invalid version artifact path');
      }
      return await loadModerationFiles(storage, row.object_prefix, row.manifest_sha256, row.cover_key);
    } catch (error) {
      request.log.warn({ versionId: row.version_id, type: error instanceof Error ? error.name : typeof error }, 'Moderation artifact verification failed');
      throw new ApiError(409, '无法核对版本文件，请确认试玩文件完整后重试。');
    }
  }

  async function verifyReviewedFiles(row: VersionRow, review: ReviewRow, request: FastifyRequest) {
    if (row.manifest_sha256 !== review.manifest_sha256 ||
        fileSnapshot(await reviewFileContents(row, request)) !== review.files_json) {
      throw new ApiError(409, '版本文件与提交审核时的摘要不一致。');
    }
  }

  function makePublic(row: VersionRow, allowRemix: number, now: string) {
    db.prepare('UPDATE game_versions SET remix_allowed = ? WHERE id = ?').run(allowRemix, row.version_id);
    db.prepare('UPDATE games SET published_version_id = ?, published_at = ?, unpublished_at = NULL WHERE id = ?')
      .run(row.version_id, now, row.game_id);
  }

  function closeSupersededReviews(gameId: string, now: string, newerReviewId: number | null) {
    db.prepare(`
      UPDATE publication_reviews SET status = 'rejected', reason = ?, auto_deadline = NULL, reviewed_at = ?
      WHERE game_id = ? AND status = 'pending_review' AND (? IS NULL OR id < ?)
    `).run('该提交已被作者发布的版本替代。', now, gameId, newerReviewId, newerReviewId);
  }

  function recordModeration(row: VersionRow, review: ReviewRow, result: ModerationResult, reviewerId: string | null) {
    const now = new Date().toISOString();
    db.prepare('UPDATE publication_reviews SET status = ?, reason = ?, auto_deadline = NULL, reviewer_id = ?, reviewed_at = ? WHERE id = ?')
      .run(result.status, result.reason, reviewerId, result.status === 'pending_review' ? null : now, review.id);
    if (result.status === 'approved') {
      makePublic(row, review.allow_remix, now);
      closeSupersededReviews(row.game_id, now, review.id);
    }
    return publicationResult(row, result);
  }

  async function restoreApprovedVersion(row: VersionRow, review: ReviewRow, allowRemix: boolean, request: FastifyRequest) {
    await verifyReviewedFiles(row, review, request);
    return withTransaction(db, () => {
      const current = requireOwnedVersion(row.version_id, row.owner_id);
      const latest = findReview(row.version_id);
      if (current.is_public) return publicationResult(current, latest);
      if (current.published_version_id !== row.published_version_id || current.manifest_sha256 !== row.manifest_sha256 ||
          latest?.id !== review.id || latest.status !== 'approved' || latest.files_json !== review.files_json) {
        throw new ApiError(409, '作品版本已更新，请刷新后重新提交。');
      }
      const now = new Date().toISOString();
      makePublic(current, Number(allowRemix), now);
      closeSupersededReviews(current.game_id, now, null);
      return publicationResult(current, latest);
    });
  }

  function respondToPublication(reply: FastifyReply, result: ReturnType<typeof publicationResult>) {
    return reply.code(result.status === 'pending_review' ? 202 : 200).send(result);
  }

  let moderationInFlight = 0;
  app.post<{ Params: { versionId: string } }>('/api/versions/:versionId/publish', async (request, reply) => {
    const user = requireUser(request);
    const { confirmed, allowRemix = false, republish = false } = bodyOf(request);
    if (confirmed !== true) throw new ApiError(400, '请先确认公开此版本和它使用的素材。');
    if (typeof allowRemix !== 'boolean') throw new ApiError(400, '请提供布尔类型的 allowRemix。');
    if (typeof republish !== 'boolean') throw new ApiError(400, '请提供布尔类型的 republish。');
    const row = requireOwnedVersion(request.params.versionId, user.id);
    const priorReview = findReview(row.version_id);
    const existing = existingPublication(row, priorReview);
    if (existing) return respondToPublication(reply, existing);
    if (priorReview?.status === 'approved' && !republish) {
      throw new ApiError(409, '已有其他公开版本。请确认是否重新发布此版本。');
    }
    if (moderationInFlight >= maxModerationInFlight) throw new ApiError(429, '正在审核多个版本，请稍后重试。');

    moderationInFlight += 1;
    try {
      if (priorReview?.status === 'approved') {
        return respondToPublication(reply, await restoreApprovedVersion(row, priorReview, allowRemix, request));
      }
      const files = await reviewFileContents(row, request);
      const beforeReview = withTransaction(db, () => {
        const current = requireOwnedVersion(row.version_id, user.id);
        const currentReview = findReview(row.version_id);
        const previous = existingPublication(current, currentReview);
        if (previous) return { existing: previous };
        if (currentReview) throw new ApiError(409, '审核记录已更新，请刷新后重新提交。');
        if (current.published_version_id !== row.published_version_id || row.manifest_sha256 !== current.manifest_sha256) {
          throw new ApiError(409, '作品版本已更新，请刷新后重新提交。');
        }
        const review = db.prepare(`
          INSERT INTO publication_reviews (version_id, game_id, manifest_sha256, files_json, status, reason, allow_remix, auto_deadline, submitted_at)
          VALUES (?, ?, ?, ?, 'pending_review', ?, ?, ?, ?) RETURNING *
        `).get(row.version_id, row.game_id, row.manifest_sha256, fileSnapshot(files), '正在自动审核。',
          Number(allowRemix), Date.now() + autoReviewDeadlineMs, new Date().toISOString()) as ReviewRow;
        return { review };
      });
      if (beforeReview.existing) return respondToPublication(reply, beforeReview.existing);
      const review = beforeReview.review;

      let result: ModerationResult;
      try {
        result = await moderateContent({
          versionId: row.version_id, manifestSha256: row.manifest_sha256, title: row.title,
          description: row.description, instructions: row.instructions, tags: JSON.parse(row.tags_json), files,
        });
        if (result.status === 'approved') await verifyReviewedFiles(row, review, request);
      } catch {
        result = { status: 'pending_review', reason: '自动审核未能完成，需要人工复核。' };
      }
      const recorded = withTransaction(db, () => {
        const current = requireOwnedVersion(row.version_id, user.id);
        const latest = findReview(row.version_id);
        if (!latest || latest.id !== review.id) throw new ApiError(409, '审核记录已更新。');
        if (latest.status !== 'pending_review' || latest.auto_deadline === null) return publicationResult(current, latest);
        if (latest.auto_deadline <= Date.now()) {
          result = { status: 'pending_review', reason: '自动审核已超时，需要人工复核。' };
        }
        return recordModeration(current, latest, result, null);
      });
      return respondToPublication(reply, recorded);
    } finally {
      moderationInFlight -= 1;
    }
  });

  app.get('/api/moderation', async (request) => {
    const reviewer = requireReviewer(request);
    const rows = db.prepare(`
      SELECT r.*, v.title, v.description, users.name AS author
      FROM publication_reviews r JOIN game_versions v ON v.id = r.version_id
      JOIN games g ON g.id = r.game_id JOIN users ON users.id = g.owner_id
      WHERE r.status = 'pending_review' AND (r.auto_deadline IS NULL OR r.auto_deadline <= ?) AND g.owner_id != ?
      ORDER BY r.id
    `).all(Date.now(), reviewer.id) as ReviewQueueRow[];
    return { reviews: rows.map(row => ({
      ...reviewDetails(row), gameId: row.game_id, versionId: row.version_id,
      title: row.title, description: row.description, author: row.author,
    })) };
  });

  app.post<{ Params: { versionId: string } }>('/api/moderation/:versionId/decision', async (request) => {
    const reviewer = requireReviewer(request);
    const { decision, reason, manifestSha256 } = bodyOf(request);
    if ((decision !== 'approve' && decision !== 'reject') ||
        typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500 ||
        typeof manifestSha256 !== 'string' || !manifestDigestPattern.test(manifestSha256)) {
      throw new ApiError(400, '请提供审核结论、1 至 500 字符的理由和有效的版本摘要。');
    }
    const row = findVersion(request.params.versionId);
    if (!row) throw missing();
    if (row.owner_id === reviewer.id) throw new ApiError(403, '作者不能人工复核自己的版本。');
    const status: ModerationResult['status'] = decision === 'approve' ? 'approved' : 'rejected';
    const trimmedReason = reason.trim();

    function getCurrentReview(version: VersionRow) {
      const review = findReview(version.version_id);
      if (!review) throw missing();
      if (review.manifest_sha256 !== manifestSha256 || version.manifest_sha256 !== manifestSha256) {
        throw new ApiError(409, '版本摘要已变化，请重新打开审核项目。');
      }
      if (review.status !== 'pending_review' && review.status === status && review.reviewer_id === reviewer.id && review.reason === trimmedReason) {
        return { existing: publicationResult(version, review) };
      }
      if (!canReviewVersion(version, review, reviewer)) throw new ApiError(409, '该版本已经处理或仍在自动审核。');
      return { review };
    }

    const current = getCurrentReview(row);
    if (current.existing) return current.existing;
    if (decision === 'approve') await verifyReviewedFiles(row, current.review, request);
    return withTransaction(db, () => {
      const latestVersion = findVersion(row.version_id);
      if (!latestVersion) throw missing();
      const latest = getCurrentReview(latestVersion);
      if (latest.existing) return latest.existing;
      if (latest.review.id !== current.review.id || latest.review.files_json !== current.review.files_json) {
        throw new ApiError(409, '审核样本已变化，请重新打开审核项目。');
      }
      return recordModeration(latestVersion, latest.review, { status, reason: trimmedReason }, reviewer.id);
    });
  });

  async function loadObject(key: string) {
    try {
      return await storage.read(key);
    } catch (error) {
      if (isMissingFile(error)) throw missing();
      throw error;
    }
  }

  app.get<{ Params: { versionId: string; '*': string } }>('/api/objects/:versionId/*', async (request, reply) => {
    const { versionId, '*': path } = request.params;
    const row = findVersion(versionId);
    if (!row) throw missing();
    const review = findReview(versionId);
    const user = getUser(db, request);
    const reviewer = canReviewVersion(row, review, user);
    if (!row.is_public && user?.id !== row.owner_id && !reviewer) throw missing();
    let mime: string;
    if (path === 'game.js') mime = 'application/octet-stream';
    else if (path === 'manifest.json') mime = 'application/json';
    else if (path === 'cover.webp' || /^assets\/[a-z0-9_-]{1,64}\.webp$/i.test(path)) mime = 'image/webp';
    else throw missing();
    const bytes = await loadObject(`${row.object_prefix}/${path}`);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (review && ((row.is_public && review.status === 'approved') || reviewer)) {
      const reviewedFile = (JSON.parse(review.files_json) as ReviewFile[]).find(file => file.path === path);
      if (row.manifest_sha256 !== review.manifest_sha256 || reviewedFile?.sha256 !== sha256) throw missing();
    }
    protectObject(reply);
    if (row.is_public) {
      const etag = `"${sha256}"`;
      reply.header('etag', etag).header('cache-control', 'public, max-age=0, must-revalidate');
      const candidates = request.headers['if-none-match']?.split(',') ?? [];
      if (candidates.some((candidate) => ['*', etag, `W/${etag}`].includes(candidate.trim()))) {
        return reply.code(304).send();
      }
    } else {
      reply.header('cache-control', 'private, no-store');
    }
    return reply.type(mime).send(bytes);
  });

  app.post('/api/play-events', { bodyLimit: 1024 }, async (request, reply) => {
    const body = bodyOf(request);
    const { versionId } = body;
    const details = playEventDetailsSchema.safeParse(body);
    if (typeof versionId !== 'string' || !idPattern.test(versionId) || !details.success) {
      throw new ApiError(400, '游玩事件无效。');
    }
    const row = findVersion(versionId);
    if (!row || (!row.is_public && getUser(db, request)?.id !== row.owner_id)) throw missing();
    const { attemptId, event, surface } = details.data;
    if (row.is_public && attemptId && surface === 'play' && event === 'load_ready') {
      db.prepare(`
        INSERT INTO game_play_attempts (attempt_id, game_id)
        SELECT ?, id FROM games
        WHERE id = ? AND published_version_id = ? AND unpublished_at IS NULL
        ON CONFLICT (attempt_id) DO NOTHING
      `).run(attemptId.toLowerCase(), row.game_id, versionId);
    }
    request.log.info({ gameId: row.game_id, versionId, ...details.data }, 'Play event');
    return reply.code(204).send();
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (!webRoot || !['GET', 'HEAD'].includes(request.method)) throw missing();
    let path: string;
    try {
      path = decodeURIComponent(request.url.split('?')[0]).slice(1);
    } catch {
      throw missing();
    }
    if (path === 'api' || path.startsWith('api/') || (path && !validPath(path.replace(/\/$/, '')))) throw missing();
    const extension = extname(path);
    if (extension && !webMime[extension]) throw missing();
    const filename = extension ? path : 'index.html';
    try {
      const bytes = await readFile(resolve(webRoot, filename));
      return reply.type(webMime[extname(filename)]).send(bytes);
    } catch (error) {
      if (isMissingFile(error)) throw missing();
      throw error;
    }
  });

  return app;
}
