import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createObjectStorage } from '../server/storage.ts';

const key = 'games/game/versions/version/game.js';
const contents = Buffer.from('game source');

test('local objects reject invalid keys and an existing object cannot be overwritten', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'looproom-storage-'));
  try {
    const storage = createObjectStorage(directory, {});
    await assert.rejects(storage.read(key), { code: 'ENOENT' });
    await assert.rejects(storage.write('../outside', contents), RangeError);
    await storage.write(key, contents);
    await assert.rejects(storage.write(key, Buffer.from('different source')), { code: 'EEXIST' });
    assert.deepEqual(await storage.read(key), contents);
    await storage.remove(key);
    await assert.rejects(storage.read(key), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const driver of ['s3', 'oss'] as const) {
  test(`${driver} sends signed requests and preserves the object on a conditional write conflict`, async (context) => {
    let stored: Buffer | undefined;
    let authenticated = false;
    let conditional = false;
    let requestedPath = '';
    const server = createServer(async (request, response) => {
      const authorization = request.headers.authorization ?? '';
      authenticated = (driver === 's3' ? /^AWS4-HMAC-SHA256 / : /^OSS4-HMAC-SHA256 /).test(authorization);
      requestedPath = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (request.method === 'GET' && !stored) {
        response.writeHead(404, { 'content-type': 'application/xml', 'x-oss-request-id': 'fixture' });
        response.end('<Error><Code>NoSuchKey</Code><Message>Missing object</Message></Error>');
      } else if (request.method === 'GET') {
        response.setHeader('content-length', stored!.byteLength);
        response.end(stored);
      } else if (request.method === 'PUT') {
        conditional = driver === 's3' ? request.headers['if-none-match'] === '*'
          : request.headers['x-oss-forbid-overwrite'] === 'true';
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        if (!stored) {
          stored = Buffer.concat(chunks);
          response.writeHead(200, { etag: '"fixture-etag"' }).end();
        } else {
          const [status, code] = driver === 's3' ? [412, 'PreconditionFailed'] : [409, 'FileAlreadyExists'];
          response.writeHead(status, { 'content-type': 'application/xml', 'x-oss-request-id': 'fixture' });
          response.end(`<Error><Code>${code}</Code><Message>Already exists</Message></Error>`);
        }
      } else if (request.method === 'DELETE') {
        stored = undefined;
        response.writeHead(204).end();
      } else {
        response.writeHead(405).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    context.after(() => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }));
    const address = server.address();
    assert(address && typeof address === 'object');
    const storage = createObjectStorage('unused-local-data', {
      OBJECT_STORAGE_DRIVER: driver,
      OBJECT_STORAGE_ENDPOINT: `http://127.0.0.1:${address.port}`,
      OBJECT_STORAGE_REGION: driver === 's3' ? 'us-east-1' : 'cn-hangzhou',
      OBJECT_STORAGE_BUCKET: 'fixture-bucket',
      OBJECT_STORAGE_ACCESS_KEY: 'fixture-access-key',
      OBJECT_STORAGE_SECRET_KEY: 'fixture-secret-key',
      OBJECT_STORAGE_FORCE_PATH_STYLE: 'true',
    });
    await assert.rejects(storage.read(key), { code: 'ENOENT' });
    assert.equal(requestedPath, driver === 's3' ? `/fixture-bucket/${key}` : `/${key}`);
    assert.equal(authenticated, true);
    await storage.write(key, contents);
    assert.equal(conditional, true);
    await assert.rejects(storage.write(key, Buffer.from('different source')), { code: 'EEXIST' });
    assert.deepEqual(await storage.read(key), contents);
    await storage.remove(key);
    await assert.rejects(storage.read(key), { code: 'ENOENT' });
  });
}
