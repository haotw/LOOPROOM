import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { MAX_POINTER_DELTA, PROTOCOL_3D_VERSION, manifestSchema, parseFrame, parseSceneFrame } from '../shared/protocol.ts';
import type { GameManifest, SceneFrame, SceneManifest } from '../shared/protocol.ts';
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
    if (Object.keys(input).sort().join() !== 'dt,keys') throw Error('bad 2D input');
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

const sceneManifest: SceneManifest = {
  ...example,
  protocolVersion: PROTOCOL_3D_VERSION,
  assets: [{ id: 'tile', path: 'assets/tile.webp', sha256 }],
  scene: { maxObjects: 2 },
};

const sceneFrame: SceneFrame = {
  status: 'playing',
  camera: { x: 0, y: 2, z: 0, yaw: 0, pitch: 0, fov: 60 },
  sky: '#041724',
  objects: [{ id: 'floor', kind: 'box', x: 0, y: 0, z: -4, w: 4, h: 1, d: 4, color: '#ffeeaa', assetId: 'tile' }],
};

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

test('3D scenes require the v2 manifest and bound frame objects to its declarations', () => {
  const [floor] = sceneFrame.objects;
  const assets = new Set(['tile']);
  const { scene, ...versionedManifest } = sceneManifest;
  assert.equal(manifestSchema.safeParse(sceneManifest).success, true);
  assert.equal(manifestSchema.safeParse(versionedManifest).success, false);
  assert.equal(manifestSchema.safeParse({ ...sceneManifest, protocolVersion: 1 }).success, false);
  assert.equal(manifestSchema.safeParse({ ...sceneManifest, scene: { maxObjects: 129 } }).success, false);

  assert.deepEqual(parseSceneFrame(sceneFrame, assets, scene.maxObjects), sceneFrame);
  assert.throws(() => parseSceneFrame(sceneFrame, new Set(), scene.maxObjects), /asset/i);
  assert.throws(() => parseSceneFrame({ ...sceneFrame, objects: [floor, floor] }, assets, scene.maxObjects), /duplicate/i);
  assert.throws(() => parseSceneFrame({ ...sceneFrame, objects: [floor, { ...floor, id: 'second' }] }, assets, 1), /up to 1/i);
  assert.throws(() => parseSceneFrame({ ...sceneFrame, objects: [{ ...floor, w: 0 }] }, assets, scene.maxObjects), /objects\.0\.w/i);
  assert.throws(() => parseSceneFrame({ ...sceneFrame, camera: { ...sceneFrame.camera, z: 257 } }, assets, scene.maxObjects), /camera\.z/i);
  assert.throws(() => parseSceneFrame({ ...sceneFrame, draw: [] }, assets, scene.maxObjects), /structure/i);
});

test('QuickJS processes host seed and keyboard snapshots without exposing host globals', async () => {
  const game = await createGameRuntime(code, example);
  try {
    assert.deepEqual(game.init(2), { status: 'playing', draw: [{ op: 'rect', x: 2, y: 2, w: 8, h: 8, color: '#ffeeaa' }] });
    assert.equal(game.tick([], { dx: 5, dy: -5, primary: true }).status, 'playing');
    assert.equal(game.tick([], { x: 50, y: 60, primary: true }).status, 'playing');
    assert.deepEqual(game.tick(['ArrowRight']), { status: 'won', draw: [{ op: 'rect', x: 3, y: 2, w: 8, h: 8, color: '#ffeeaa' }] });
  } finally {
    game.dispose();
  }
});

test('v1 canvas games can opt in to bounded absolute pointer snapshots', async () => {
  const source = `
    function init() { return JSON.stringify({status:'playing', draw:[]}); }
    function tick({ pointer }) {
      const { x, y, primary } = pointer;
      return JSON.stringify({status: primary ? 'won' : 'playing', draw:[{op:'rect', x, y, w:8, h:8, color:'#ffeeaa'}]});
    }
  `;
  const manifest = { ...example, pointer: 'absolute' } as const;
  assert.equal(manifestSchema.safeParse(manifest).success, true);
  assert.equal(manifestSchema.safeParse({ ...sceneManifest, pointer: 'absolute' }).success, false);
  const game = await createGameRuntime(source, manifest);
  try {
    game.init(1);
    const idle = game.tick([]);
    assert.deepEqual(idle.draw[0], { op: 'rect', x: 0, y: 0, w: 8, h: 8, color: '#ffeeaa' });
    assert.equal(idle.status, 'playing');
    const clicked = game.tick([], { x: 141.5, y: 219.25, primary: true });
    assert.deepEqual(clicked.draw[0], { ...idle.draw[0], x: 141.5, y: 219.25 });
    assert.equal(clicked.status, 'won');
    assert.deepEqual(game.tick([], { x: -50, y: 1000, primary: false }).draw[0], { ...idle.draw[0], y: 270 });
    assert.deepEqual(game.tick([], { x: Infinity, y: NaN, primary: false }), idle);
    assert.deepEqual(game.tick([], { dx: 5, dy: -5, primary: true }), idle);
  } finally {
    game.dispose();
  }
});

test('the validator exercises a click for v1 canvas games that opt in', async () => {
  const source = `
    function init() { return JSON.stringify({status:'playing', draw:[]}); }
    function tick({ pointer }) {
      if (pointer.primary) throw Error('unexpected canvas click');
      return init();
    }
  `;
  const manifest = { ...manifestFor(source), pointer: 'absolute' } as const;
  await assert.rejects(validateGame(source, manifest), /unexpected canvas click/i);
});

test('3D QuickJS passes bounded pointer snapshots and the validator exercises mouse input', async () => {
  const source = `
    const scene = ${JSON.stringify(sceneFrame)};
    function init() { return JSON.stringify(scene); }
    function tick(input) {
      if (input.dt !== 1 / 60) throw Error('bad timestep');
      const { dx, dy, primary } = input.pointer;
      const camera = { ...scene.camera, x: dx, y: dy };
      const hud = { objective: input.keys.join(), crosshair: primary };
      return JSON.stringify({ ...scene, camera, hud });
    }
  `;
  const game = await createGameRuntime(source, sceneManifest);
  try {
    assert.deepEqual(game.init(1), sceneFrame);
    const idle = game.tick([]);
    assert.deepEqual(idle.camera, { ...sceneFrame.camera, x: 0, y: 0 });
    assert.deepEqual(idle.hud, { objective: '', crosshair: false });
    const active = game.tick(['KeyW'], { dx: 500, dy: -500, primary: true });
    assert.deepEqual(active.camera, { ...sceneFrame.camera, x: MAX_POINTER_DELTA, y: -MAX_POINTER_DELTA });
    assert.deepEqual(active.hud, { objective: 'KeyW', crosshair: true });
    assert.deepEqual(game.tick([], { dx: Infinity, dy: NaN, primary: false }), idle);
  } finally {
    game.dispose();
  }

  await validateGame(source, { ...sceneManifest, entry: manifestFor(source).entry });
  const rejectsPrimary = `${source}
    const originalTick = tick;
    tick = (input) => {
      if (input.pointer.primary) throw Error('unexpected primary input');
      return originalTick(input);
    };
  `;
  await assert.rejects(validateGame(rejectsPrimary, { ...sceneManifest, entry: manifestFor(rejectsPrimary).entry }), /unexpected primary input/i);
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
