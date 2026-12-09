import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { CanvasManifest, SceneManifest } from '../shared/protocol.ts';
import type { InteractionTest } from '../server/generation/playtest.ts';
import { collectValidationEvidence, validateGame } from '../server/validate-game.ts';

function manifestFor(source: string): CanvasManifest {
  return {
    protocolVersion: 1, gameId: 'game', versionId: 'version',
    entry: { path: 'game.js', sha256: createHash('sha256').update(source).digest('hex') },
    cover: { path: 'cover.webp', sha256: '0'.repeat(64) },
    assets: [], canvas: { width: 480, height: 270 }, controls: [],
  };
}

const canvasSource = `
let count = 0;
let selected = false;
function frame() {
  const text = selected ? 'Tile selected' : 'Choose tile';
  return JSON.stringify({ status: 'playing', draw: [{ op: 'text', text, x: 0, y: 0, size: 12, color: '#ffffff' }] });
}
function init({seed}) { count++; selected = false; canSelect = seed === 42; return frame(); }
let canSelect;
function tick({keys, pointer}) {
  if (canSelect && count === 1 && keys.includes('KeyE') && pointer.primary && pointer.x === 45 && pointer.y === 31) {
    if (selected) throw new Error('Click delivered twice');
    selected = true;
  }
  return frame();
}`;
const canvasReplay: InteractionTest = {
  name: 'select tile', seed: 42, actions: [{ frames: 2, keys: ['KeyE'], click: { x: 45, y: 31 } }],
  checks: [{ type: 'canvas-text-includes', text: 'Tile selected' }],
};

test('isolates each seeded replay and records the actual first before and after frames', async () => {
  const manifest = { ...manifestFor(canvasSource), pointer: 'absolute' as const };
  const evidence = await collectValidationEvidence(canvasSource, manifest, undefined, [canvasReplay, { ...canvasReplay, name: 'repeat selection' }]);
  assert.ok(evidence.interactionFrames);
  const { before, after } = evidence.interactionFrames;
  assert.ok('draw' in before && 'draw' in after);
  assert.deepEqual(before.draw[0], { op: 'text', text: 'Choose tile', x: 0, y: 0, size: 12, color: '#ffffff' });
  assert.deepEqual(after.draw[0], { op: 'text', text: 'Tile selected', x: 0, y: 0, size: 12, color: '#ffffff' });
  assert.deepEqual(evidence.interactionTests?.map(({ name, framesExecuted }) => ({ name, framesExecuted })), [
    { name: 'select tile', framesExecuted: 2 }, { name: 'repeat selection', framesExecuted: 2 },
  ]);
  assert.equal(evidence.lastFrame.status, 'playing');
});

test('retains the canvas pointer across frames and actions after releasing the click', async () => {
  const source = `
let clicks, hoveredFrames;
function frame(text) {
  return JSON.stringify({status: 'playing', draw: [{op: 'text', text, x: 0, y: 0, size: 12, color: '#ffffff'}]});
}
function init() { clicks = 0; hoveredFrames = 0; return frame('Choose a tile'); }
function tick({keys, pointer}) {
  const overTile = pointer.x === 45 && pointer.y === 31;
  if (overTile && pointer.primary) clicks++;
  if (overTile && !pointer.primary) hoveredFrames++;
  return frame(clicks === 1 && hoveredFrames === 2 && keys.includes('KeyE') ? 'Tile still hovered' : 'Choose a tile');
}`;
  const manifest = { ...manifestFor(source), pointer: 'absolute' as const };
  const replay: InteractionTest = {
    name: 'hover after clicking', seed: 42,
    actions: [{ frames: 2, keys: [], click: { x: 45, y: 31 } }, { frames: 1, keys: ['KeyE'] }],
    checks: [{ type: 'canvas-text-includes', text: 'Tile still hovered' }],
  };
  await validateGame(source, manifest, undefined, [replay]);
});

test('rejects an interaction whose frame assertion fails and reports the triggering inputs', async () => {
  const manifest = { ...manifestFor(canvasSource), pointer: 'absolute' as const };
  await assert.rejects(
    validateGame(canvasSource, manifest, undefined, [{ ...canvasReplay, seed: 43 }]),
    /select tile.*action 1.*frame 2.*KeyE.*canvas-text-includes.*Tile selected/i,
  );
});

test('requires feedback to appear after the inputs when a change is expected', async () => {
  const manifest = { ...manifestFor(canvasSource), pointer: 'absolute' as const };
  await assert.rejects(
    validateGame(canvasSource, manifest, undefined, [{ ...canvasReplay, seed: 43,
      checks: [{ type: 'canvas-text-includes', text: 'Choose tile', changes: true }] }]),
    /select tile.*canvas-text-includes.*already matched before/i,
  );
});

test('requires every requested input frame to execute before validating the replay', async () => {
  const source = canvasSource.replace("status: 'playing'", "status: selected ? 'won' : 'playing'");
  const manifest = { ...manifestFor(source), pointer: 'absolute' as const };
  await assert.rejects(
    validateGame(source, manifest, undefined, [canvasReplay]),
    /select tile.*won.*action 1.*frame 1.*KeyE/i,
  );
});

test('validates interaction protocol and frame budget before starting the guest', async () => {
  const manifest = manifestFor(canvasSource);
  await assert.rejects(validateGame(canvasSource, manifest, undefined, [canvasReplay]), /select tile.*action 1.*absolute/i);
  await assert.rejects(
    validateGame(canvasSource, manifest, undefined, [{ ...canvasReplay, actions: Array.from({ length: 5 }, () => ({ keys: [], frames: 30 })) }]),
    /120 frames/i,
  );
  await assert.rejects(
    validateGame(canvasSource, manifest, undefined, [{ ...canvasReplay, actions: [{ keys: [], frames: 1 }],
      checks: [{ type: 'object-moves', objectId: 'player', axis: 'x', direction: 'increase' }] }]),
    /select tile.*object-moves.*3D/i,
  );
});

const sceneSource = `
let x, turned;
function frame() {
  const base = { kind: 'box', w: 1, h: 1, d: 1, color: '#ffffff' };
  return JSON.stringify({
    status: 'playing', sky: '#113344', camera: {x: 0, y: 4, z: 6, yaw: 0, pitch: 0, fov: 60},
    objects: [
      { ...base, id: 'pilot', x, y: 0, z: 0, forward: turned ? {x: 4, z: 0} : {x: 0, z: 1} },
      { ...base, id: 'trail', x: x - 2, y: 0, z: -3 },
      { ...base, id: 'anchor', x: 3, y: 0, z: 0, label: {text: turned ? 'Ready' : 'Idle', face: 'front'} },
    ],
    hud: { objective: turned ? 'Guide to anchor' : 'Pilot', detail: 'Step 1 | Speed ' + (3.25 - x) },
  });
}
function init() { x = 0; turned = false; return frame(); }
function tick({keys, pointer}) {
  if (keys.includes('KeyD')) x += 1;
  if (pointer.dx === 24 && pointer.primary) turned = true;
  return frame();
}`;
const sceneReplay: InteractionTest = {
  name: 'guide pilot', seed: 11, actions: [{ frames: 2, keys: ['KeyD'], look: { dx: 24, dy: 0, primary: true } }],
  checks: [
    { type: 'object-moves', objectId: 'pilot', axis: 'x', direction: 'increase' },
    { type: 'object-faces', objectId: 'pilot', towardId: 'anchor' },
    { type: 'distance-changes', firstId: 'pilot', secondId: 'anchor', direction: 'decrease' },
    { type: 'label-equals', objectId: 'anchor', text: 'Ready' },
    { type: 'hud-includes', field: 'objective', text: 'Guide' },
    { type: 'hud-number-changes', field: 'detail', index: 1, direction: 'decrease' },
  ],
};

test('validates observed displacement, heading, distance, label and HUD from a nonterminal scene', async () => {
  const manifest: SceneManifest = { ...manifestFor(sceneSource), protocolVersion: 2, scene: { maxObjects: 10 } };
  await validateGame(sceneSource, manifest, undefined, [sceneReplay]);
  await assert.rejects(
    validateGame(sceneSource, manifest, undefined, [{ ...sceneReplay,
      checks: [{ type: 'object-faces', objectId: 'pilot', towardId: 'trail' }] }]),
    /guide pilot.*object-faces.*pilot.*trail/i,
  );
  await assert.rejects(
    validateGame(sceneSource, manifest, undefined, [{ ...sceneReplay,
      checks: [{ type: 'hud-number-changes', field: 'detail', direction: 'decrease' }] }]),
    /guide pilot.*hud-number-changes.*detail.*1.*1/i,
  );
});

const screenSource = `
let x, z, cameraX;
function frame() {
  return JSON.stringify({
    status: 'playing', sky: '#113344',
    camera: { x: cameraX, y: 0, z: 0, yaw: Math.PI, pitch: 0, fov: 90 },
    objects: [{ id: 'pilot', kind: 'box', x, y: 0, z, w: 1, h: 1, d: 1, color: '#ffffff' }],
  });
}
function init() { x = 0; z = 10; cameraX = 0; return frame(); }
function tick({keys}) {
  if (keys.includes('ArrowLeft')) x -= 1;
  if (keys.includes('ArrowRight')) x += 1;
  if (keys.includes('KeyC')) cameraX += 2;
  if (keys.includes('KeyB')) z = -10;
  if (keys.includes('KeyN')) z = 0.01;
  if (keys.includes('KeyO')) x = 30;
  return frame();
}`;
const screenManifest: SceneManifest = { ...manifestFor(screenSource), protocolVersion: 2, scene: { maxObjects: 1 } };

function screenReplay(keys: InteractionTest['actions'][number]['keys'], direction: 'left' | 'right'): InteractionTest {
  return {
    name: 'visible pilot motion', seed: 11, actions: [{ keys, frames: 1 }],
    checks: [{ type: 'object-screen-moves', objectId: 'pilot', direction }],
  };
}

test('measures horizontal screen movement with the actual camera direction', async () => {
  const wrongWay = screenReplay(['ArrowLeft'], 'left');
  await assert.rejects(validateGame(screenSource, screenManifest, undefined, [wrongWay]),
    /object-screen-moves.*pilot.*move left/i);
  await validateGame(screenSource, screenManifest, undefined, [screenReplay(['ArrowLeft'], 'right')]);
  await validateGame(screenSource, screenManifest, undefined, [screenReplay(['ArrowRight'], 'left')]);
  await validateGame(screenSource, screenManifest, undefined, [{ ...wrongWay,
    checks: [{ type: 'object-moves', objectId: 'pilot', axis: 'x', direction: 'decrease' }] }]);
});

test('projects each scene with its own camera and rejects centers outside the viewport', async () => {
  await validateGame(screenSource, screenManifest, undefined, [screenReplay(['ArrowRight', 'KeyC'], 'right')]);
  for (const key of ['KeyB', 'KeyN', 'KeyO'] as const) {
    await assert.rejects(validateGame(screenSource, screenManifest, undefined, [screenReplay([key], 'left')]),
      /object-screen-moves.*pilot.*outside the viewport in the final frame/i);
  }
});
