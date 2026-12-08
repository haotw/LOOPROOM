import { createReadStream } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import OSS from 'ali-oss';
import { MAX_ASSET_BYTES } from '../shared/protocol.ts';

const segment = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*(?![\s\S])/i;
const windowsDeviceName = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const requestTimeoutMs = 20_000;

export type ObjectStorage = {
  read(key: string): Promise<Buffer>;
  write(key: string, bytes: Uint8Array): Promise<void>;
  remove(key: string): Promise<void>;
};

export function validPath(path: string): boolean {
  return path.length <= 512 && path.split('/').every((part) =>
    part.length <= 120 && segment.test(part) && !windowsDeviceName.test(part));
}

export function createLocalObjectStorage(dataDir: string): ObjectStorage {
  const directory = resolve(dataDir, 'objects');
  return validateKeys({
    async read(key) {
      return boundedBody(createReadStream(resolve(directory, key)));
    },
    async write(key, bytes) {
      const target = resolve(directory, key);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
    },
    async remove(key) {
      try {
        await unlink(resolve(directory, key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
  });
}

function validateKeys(storage: ObjectStorage): ObjectStorage {
  const validate = (key: string) => {
    if (!validPath(key)) throw new RangeError('Invalid object key');
  };
  return {
    async read(key) {
      validate(key);
      return storage.read(key);
    },
    async write(key, bytes) {
      validate(key);
      if (bytes.byteLength > MAX_ASSET_BYTES) throw new RangeError('Object exceeds its size limit');
      return storage.write(key, bytes);
    },
    async remove(key) {
      validate(key);
      return storage.remove(key);
    },
  };
}

function storageError(code: string, message: string, cause?: unknown): Error {
  return Object.assign(new Error(message, { cause }), { code });
}

async function boundedBody(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > MAX_ASSET_BYTES) throw storageError('EFBIG', '对象超出大小限制。');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

async function remoteOperation<T>(operation: 'read' | 'write' | 'remove', run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const remote = error as {
      code?: string;
      name?: string;
      status?: number;
      $metadata?: { httpStatusCode?: number };
    };
    const code = remote.code ?? remote.name;
    const status = remote.status ?? remote.$metadata?.httpStatusCode;
    if (operation === 'read' && (code === 'NoSuchKey' || (status === 404 && code === 'NotFound'))) {
      throw storageError('ENOENT', '对象不存在。', error);
    }
    if (operation === 'write' && (status === 412 || code === 'FileAlreadyExists' || code === 'ObjectAlreadyExists')) {
      throw storageError('EEXIST', '对象已存在。', error);
    }
    if (code === 'EFBIG') throw error;
    throw storageError('ESTORAGE', '对象存储请求失败。请检查服务连接和访问权限。', error);
  }
}

function setting(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`对象存储需要设置 ${name}。`);
  return value;
}

function parseEndpoint(raw?: string): URL | undefined {
  if (!raw) return undefined;
  const url = URL.parse(raw);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || url.pathname !== '/') {
    throw new Error('OBJECT_STORAGE_ENDPOINT 必须为 HTTP 或 HTTPS 服务地址。');
  }
  return url;
}

export function createObjectStorage(dataDir: string, env: NodeJS.ProcessEnv = process.env): ObjectStorage {
  const driver = env.OBJECT_STORAGE_DRIVER?.trim() || 'local';
  if (driver === 'local') return createLocalObjectStorage(dataDir);
  if (driver !== 's3' && driver !== 'oss') throw new Error('OBJECT_STORAGE_DRIVER 应为 local、s3 或 oss。');

  const bucket = setting(env, 'OBJECT_STORAGE_BUCKET');
  const accessKeyId = setting(env, 'OBJECT_STORAGE_ACCESS_KEY');
  const secretAccessKey = setting(env, 'OBJECT_STORAGE_SECRET_KEY');
  const endpoint = parseEndpoint(env.OBJECT_STORAGE_ENDPOINT?.trim());
  if (driver === 's3') {
    const pathStyle = env.OBJECT_STORAGE_FORCE_PATH_STYLE?.trim() || 'false';
    if (!['true', 'false'].includes(pathStyle)) throw new Error('OBJECT_STORAGE_FORCE_PATH_STYLE 应为 true 或 false。');
    const client = new S3Client({
      region: env.OBJECT_STORAGE_REGION?.trim() || 'us-east-1',
      endpoint: endpoint?.origin,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: pathStyle === 'true',
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
    const deadline = () => ({ abortSignal: AbortSignal.timeout(requestTimeoutMs) });
    return validateKeys({
      read: (key) => remoteOperation('read', async () => {
        const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), deadline());
        if (!(response.Body instanceof Readable)) throw new Error('Storage response has no readable body');
        return boundedBody(response.Body);
      }),
      write: (key, bytes) => remoteOperation('write', async () => {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, IfNoneMatch: '*' }), deadline());
      }),
      remove: (key) => remoteOperation('remove', async () => {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), deadline());
      }),
    });
  }

  const region = setting(env, 'OBJECT_STORAGE_REGION').replace(/^oss-/, '');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(region)) throw new Error('OBJECT_STORAGE_REGION 格式无效。');
  const client = new OSS({
    bucket,
    accessKeyId,
    accessKeySecret: secretAccessKey,
    region: 'oss-' + region,
    endpoint: endpoint?.origin,
    secure: !endpoint || endpoint.protocol === 'https:',
    authorizationV4: true,
    timeout: requestTimeoutMs,
  });
  return validateKeys({
    read: (key) => remoteOperation('read', async () => {
      const response = await client.getStream(key);
      return boundedBody(response.stream);
    }),
    write: (key, bytes) => remoteOperation('write', async () => {
      await client.put(key, Buffer.from(bytes), { headers: { 'x-oss-forbid-overwrite': 'true' } });
    }),
    remove: (key) => remoteOperation('remove', async () => {
      await client.delete(key);
    }),
  });
}

export function readObject(dataDir: string, key: string): Promise<Buffer> {
  return createLocalObjectStorage(dataDir).read(key);
}

export function writeObject(dataDir: string, key: string, bytes: Uint8Array): Promise<void> {
  return createLocalObjectStorage(dataDir).write(key, bytes);
}

export function removeObject(dataDir: string, key: string): Promise<void> {
  return createLocalObjectStorage(dataDir).remove(key);
}
