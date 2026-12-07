import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { manifestSchema, parseFrame } from '../shared/protocol.ts';
import type { GameManifest } from '../shared/protocol.ts';
import { createGameRuntime } from '../shared/runtime.ts';
import { validateGame } from '../server/validate-game.ts';
import { fetchObject, getManifestUrl, webpSize } from '../web/player/load-game.ts';

const sha256 = '0'.repeat(64);
const code = `
  let x;
  function render(status) {
    return JSON.stringify({status, draw:[{op:'rect', x, y:2, w:8, h:8, color:'#ffeeaa'}]});
  }
  function init(options) {
    if ([typeof document, typeof window, typeof fetch, typeof process, typeof require, typeof importScripts]
        .some(value => value !== 'undefined')) throw Error('guest can access host');
    x = options.seed % 100;
    return render('playing');
  }
  function tick(input) {
    if (input.dt !== 1 / 60) throw Error('bad timestep');
    if (input.keys.includes('ArrowRight')) x++;
    return render(x === 3 ? 'won' : 'playing');
  }
`;

const example: GameManifest = {
  protocolVersion: 1, gameId: 'game', versionId: 'version',
  entry: { path: 'game.js', sha256 }, cover: { path: 'cover.webp', sha256 }, assets: [],
  canvas: { width: 480, height: 270 }, controls: [{ key: 'ArrowRight', label: 'Move right' }],
};

function manifestFor(source: string): GameManifest {
  return { ...example, entry: { ...example.entry, sha256: createHash('sha256').update(source).digest('hex') } };
}

test('manifest rejects paths outside the version and mismatched asset IDs', () => {
  assert.equal(manifestSchema.safeParse(example).success, true);
  assert.equal(manifestSchema.safeParse({ ...example, entry: { path: '../game.js', sha256 } }).success, false);
  assert.equal(manifestSchema.safeParse({ ...example, assets: [{ id: 'circle', path: 'assets/square.webp', sha256 }] }).success, false);
});

test('checked frames reject unknown assets, unbounded coordinates and unchecked fields', () => {
  const frame = { status: 'playing', draw: [{ op: 'image', assetId: 'tile', x: 0, y: 0, w: 10, h: 10 }] };
  assert.deepEqual(parseFrame(frame, new Set(['tile'])), frame);
  assert.throws(() => parseFrame(frame, new Set()), /asset/i);
  assert.throws(() => parseFrame({ ...frame, draw: [{ ...frame.draw[0], x: 1e99 }] }, new Set(['tile'])), /frame/i);
  assert.throws(() => parseFrame({ ...frame, unknown: true }, new Set(['tile'])), /frame/i);
});

test('QuickJS processes host seed and keyboard snapshots without exposing host globals', async () => {
  const game = await createGameRuntime(code, example);
  try {
    assert.deepEqual(game.init(2), { status: 'playing', draw: [{ op: 'rect', x: 2, y: 2, w: 8, h: 8, color: '#ffeeaa' }] });
    assert.equal(game.tick([]).status, 'playing');
    assert.deepEqual(game.tick(['ArrowRight']), { status: 'won', draw: [{ op: 'rect', x: 3, y: 2, w: 8, h: 8, color: '#ffeeaa' }] });
  } finally {
    game.dispose();
  }
});

test('validator rejects a non-string frame through its child process', async () => {
  const source = `function init() { return {status:'playing', draw:[]}; } function tick() {}`;
  await assert.rejects(validateGame(source, manifestFor(source)), /JSON string/i);
});

test('validator interrupts a game that loops during tick and can run another game', async () => {
  const source = `function init() { return '{"status":"playing","draw":[]}'; } function tick() { while (true) {} }`;
  await assert.rejects(validateGame(source, manifestFor(source)), /time|interrupt/i);
  await validateGame(code, manifestFor(code));
});

test('only same-origin manifest paths for the requested version are accepted', () => {
  const origin = 'http://localhost:4173';
  assert.equal(getManifestUrl('/api/objects/version/manifest.json', origin, 'version').origin, origin);
  assert.throws(() => getManifestUrl('https://elsewhere.test/api/objects/version/manifest.json', origin), /address/i);
  assert.throws(() => getManifestUrl('/api/objects/version/manifest.json', origin, 'other'), /address/i);
});

test('object loader checks streamed bytes and digests before use', async () => {
  const url = new URL('https://app.test/api/objects/version/game.js');
  const body = 'export bytes';
  const digest = createHash('sha256').update(body).digest('hex');
  const fetchObjectBytes = async () => new Response(body);
  const signal = new AbortController().signal;
  assert.equal(new TextDecoder().decode(await fetchObject(url, digest, body.length, signal, fetchObjectBytes)), body);
  await assert.rejects(fetchObject(url, sha256, body.length, signal, fetchObjectBytes), /digest/i);
  await assert.rejects(fetchObject(url, digest, body.length - 1, signal, fetchObjectBytes), /size limit/i);
});

test('WebP bitmap size is checked before decode', () => {
  // A lossless 1×1 canvas header with a four-byte dimension word.
  const bytes = Uint8Array.from(Buffer.from('5249464612000000574542505650384c050000002f0000000000', 'hex'));
  assert.deepEqual(webpSize(bytes), { width: 1, height: 1 });
  bytes[21] = 0xff;
  bytes[22] = 0x3f;
  assert.throws(() => webpSize(bytes), /dimensions/i);
});
