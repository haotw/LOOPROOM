import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import sharp from 'sharp';
import { loadGame } from '../web/player/load-game.ts';

const origin = 'http://localhost:4173';
const base = '/api/objects/play-version/';
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function browserGlobal(t: TestContext, key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => Reflect.deleteProperty(globalThis, key));
}

async function fixture(t: TestContext) {
  const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#104387' } }).webp().toBuffer();
  const assets = ['table', 'card', 'background'].map(id => ({ id, path: 'assets/' + id + '.webp', sha256: digest(image) }));
  const entry = { path: 'game.js', sha256: digest(Buffer.from('game source')) };
  const manifest = Buffer.from(JSON.stringify({
    protocolVersion: 1, gameId: 'play-game', versionId: 'play-version', canvas: { width: 320, height: 200 },
    controls: [], entry, assets, cover: { path: 'cover.webp', sha256: digest(image) },
  }));
  const files = new Map([
    ['manifest.json', manifest], [entry.path, Buffer.from('game source')], ...assets.map(({ path }) => [path, image] as const),
  ]);
  browserGlobal(t, 'location', { origin });
  return { files, manifest };
}

test('Play requests all required objects in parallel and reports verified file progress', async (t) => {
  const { files, manifest } = await fixture(t);
  const pending: string[] = [];
  const progress: number[] = [];
  const closed: unknown[] = [];
  const gate = Promise.withResolvers<void>();
  browserGlobal(t, 'createImageBitmap', async () => ({ width: 1, height: 1, close: () => closed.push(null) }));
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    const file = url.pathname.slice(base.length);
    if (file !== 'manifest.json') {
      pending.push(file);
      if (pending.length === files.size - 1) gate.resolve();
      await gate.promise;
    }
    return new Response(Uint8Array.from(files.get(file)!));
  });
  const loading = loadGame(base + 'manifest.json', digest(manifest), 'play-version', new AbortController().signal,
    (done: number, total: number) => {
      assert.equal(total, files.size);
      progress.push(done);
    });
  const timeout = setTimeout(() => gate.reject(new Error('Required objects did not start together')), 500);
  try {
    const game = await loading;
    assert.deepEqual(pending, [...files.keys()].slice(1));
    assert.deepEqual(progress, [1, 2, 3, 4, 5]);
    assert.equal(game.source, 'game source');
    assert.equal(game.images.size, 3);
    assert.equal(closed.length, 0);
  } finally {
    clearTimeout(timeout);
  }
});

test('a failed parallel download aborts remaining requests and closes a bitmap decoded after failure', { timeout: 2000 }, async (t) => {
  const { files, manifest } = await fixture(t);
  const decoding = Promise.withResolvers<void>();
  const finishDecode = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  browserGlobal(t, 'createImageBitmap', async () => {
    decoding.resolve();
    await finishDecode.promise;
    return { width: 1, height: 1, close: () => closed.resolve() };
  });
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, { signal }: RequestInit) => {
    const file = url.pathname.slice(base.length);
    if (file !== 'manifest.json') signals.push(signal!);
    if (file === 'game.js') {
      await decoding.promise;
      return new Response(null, { status: 404 });
    }
    if (file !== 'manifest.json' && file !== 'assets/table.webp') {
      return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
    }
    return new Response(Uint8Array.from(files.get(file)!));
  });
  const controller = new AbortController();
  await assert.rejects(loadGame(base + 'manifest.json', digest(manifest), 'play-version', controller.signal), /HTTP 404/);
  assert.equal(controller.signal.aborted, false);
  assert.equal(signals.length, 4);
  assert.ok(signals.every(signal => signal.aborted));
  finishDecode.resolve();
  await closed.promise;
});


test('leaving during download cancels all requests for the previous attempt', { timeout: 2000 }, async (t) => {
  const { files, manifest } = await fixture(t);
  const started = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const progress: number[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, { signal }: RequestInit) => {
    const file = url.pathname.slice(base.length);
    if (file === 'manifest.json') return new Response(Uint8Array.from(files.get(file)!));
    signals.push(signal!);
    if (signals.length === files.size - 1) started.resolve();
    return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
  });
  const controller = new AbortController();
  const loading = loadGame(base + 'manifest.json', digest(manifest), 'play-version', controller.signal,
    (done) => progress.push(done));
  await started.promise;
  controller.abort();
  await assert.rejects(loading, { name: 'AbortError' });
  assert.ok(signals.every(signal => signal.aborted));
  assert.deepEqual(progress, [1]);
});

test('Play sends correlated events without requiring telemetry delivery to succeed', async (t) => {
  const requests: unknown[] = [];
  t.mock.method(console, 'info', () => undefined);
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, '/api/play-events');
    assert.equal(options.keepalive, true);
    assert.equal(options.credentials, 'same-origin');
    requests.push(JSON.parse(String(options.body)));
    throw new Error('analytics connection unavailable');
  });
  const { createPlayReporter } = await import('../web/player/play-events.ts');
  const record = createPlayReporter('play-version', 'play');
  record('load_started');
  record('load_ready', { durationMs: 45 });
  record('play_ended', { durationMs: 86, result: 'won' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);
  const [started, ready, ended] = requests as Record<string, unknown>[];
  assert.match(String(started.attemptId), /^[\da-f-]{36}$/);
  assert.deepEqual(ready, { ...started, event: 'load_ready', durationMs: 45 });
  assert.deepEqual(ended, { ...started, event: 'play_ended', durationMs: 86, result: 'won' });
});
