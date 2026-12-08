import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { CanvasManifest, SceneManifest } from '../shared/protocol.ts';
import { collectValidationEvidence, validateGame } from '../server/validate-game.ts';
import type { Playtest } from '../server/generation/playtest.ts';

function canvas(source: string): CanvasManifest {
  return {
    protocolVersion: 1, gameId: 'game', versionId: 'version',
    entry: { path: 'game.js', sha256: createHash('sha256').update(source).digest('hex') },
    cover: { path: 'cover.webp', sha256: '0'.repeat(64) },
    assets: [], canvas: { width: 480, height: 270 }, controls: [],
  };
}

const keyboardGame = [
  'let starts = 0;',
  'let progress, seed;',
  'function frame(status) { return JSON.stringify({status,draw:[]}); }',
  'function init(options) { starts++; progress = 0; seed = options.seed; return frame("playing"); }',
  'function tick({keys}) {',
  '  if (starts === 1 && seed === 42 && keys.includes("ArrowRight")) progress++;',
  '  return frame(progress === 2 ? "won" : "playing");',
  '}',
].join('\n');

const keyboardPlaytest: Playtest = {
  seed: 42, actions: [{ keys: ['ArrowRight'], frames: 2 }], expected: 'won',
};

test('runs the bounded keyboard scenario from a fresh runtime with the requested seed', async () => {
  await validateGame(keyboardGame, canvas(keyboardGame), keyboardPlaytest);
  await assert.rejects(
    validateGame(keyboardGame, canvas(keyboardGame), { ...keyboardPlaytest, seed: 43 }),
    /expected won.*playing.*action 1.*frame 2/i,
  );
});

test('reports the actual terminal state for a mismatched playable outcome', async () => {
  await assert.rejects(
    validateGame(keyboardGame, canvas(keyboardGame), { ...keyboardPlaytest, expected: 'lost' }),
    /expected lost.*won.*action 1.*frame 2/i,
  );
});

test('preserves baseline validation when no scenario is provided', async () => {
  const manifest = canvas(keyboardGame);
  await validateGame(keyboardGame, manifest);
  const invalid = keyboardGame.replace('return frame(progress === 2 ? "won" : "playing");', 'if (keys.includes("ArrowRight")) throw Error("broken keyboard path"); return frame("playing");');
  await assert.rejects(validateGame(invalid, canvas(invalid)), /broken keyboard path/i);
});

test('checks click input exactly once for a v1 canvas action', async () => {
  const source = [
    'let clicked;',
    'function frame(status) { return JSON.stringify({status,draw:[]}); }',
    'function init() { clicked = false; return frame("playing"); }',
    'function tick({pointer}) {',
    '  if (pointer.primary) {',
    '    if (clicked) throw Error("click delivered twice");',
    '    clicked = pointer.x === 45 && pointer.y === 31;',
    '  } else if (clicked) return frame("won");',
    '  return frame("playing");',
    '}',
  ].join('\n');
  const scenario: Playtest = { seed: 2, actions: [{ keys: [], frames: 2, click: { x: 45, y: 31 } }], expected: 'won' };
  await validateGame(source, { ...canvas(source), pointer: 'absolute' }, scenario);
  await assert.rejects(validateGame(source, canvas(source), scenario), /action 1.*absolute/i);
});

test('checks relative pointer and terminal state for a v2 scene', async () => {
  const source = [
    'let moved;',
    'function frame(status) {',
    '  return JSON.stringify({status,camera:{x:0,y:0,z:0,yaw:0,pitch:0,fov:60},objects:[],sky:"#113344"});',
    '}',
    'function init() { moved = false; return frame("playing"); }',
    'function tick({keys,pointer}) {',
    '  if (pointer.dx === 24 && pointer.dy === -11 && pointer.primary) {',
    '    if (moved) throw Error("pointer delivered twice");',
    '    moved = true;',
    '  } else if (moved && keys.includes("KeyW")) return frame("lost");',
    '  return frame("playing");',
    '}',
  ].join('\n');
  const manifest: SceneManifest = { ...canvas(source), protocolVersion: 2, scene: { maxObjects: 10 } };
  await validateGame(source, manifest, {
    seed: 1, actions: [{ keys: ['KeyW'], frames: 2, look: { dx: 24, dy: -11, primary: true } }], expected: 'lost',
  });
});

test('rejects a playtest that exceeds the action frame limit', async () => {
  await assert.rejects(validateGame(keyboardGame, canvas(keyboardGame), {
    ...keyboardPlaytest, actions: [{ keys: ['ArrowRight'], frames: 31 }],
  }), /frames/i);
});


test('QA evidence records the smoke frames and only the inputs actually executed', async () => {
  const source = [
    'function frame(status, x) {',
    '  const draw = Array.from({length:64}, () => ({op:"text",x,y:20,text:"观察".repeat(75),size:12,color:"#ffffff"}));',
    '  return JSON.stringify({status,draw});',
    '}',
    'function init() { return frame("playing", 0); }',
    'function tick({keys}) { return keys.includes("ArrowLeft") ? frame("lost", 8) : frame("playing", 4); }',
  ].join('\n');
  const evidence = await collectValidationEvidence(source, canvas(source));
  assert.equal(evidence.initialFrame.status, 'playing');
  assert.equal(evidence.lastFrame.status, 'lost');
  assert.ok('draw' in evidence.lastFrame);
  assert.equal(evidence.lastFrame.draw.length, 64);
  const command = evidence.lastFrame.draw[0];
  assert.ok(command.op === 'text');
  assert.equal(command.x, 8);
  assert.deepEqual(evidence.smoke, {
    seed: 20261207, initialStatus: 'playing', finalStatus: 'lost',
    inputs: [{ keys: [] }, { keys: ['ArrowLeft'] }],
  });
  assert.equal(evidence.playtest, undefined);
});

test('QA evidence uses the replay frames and counts ticks only up to the observed outcome', async () => {
  const source = keyboardGame.replace('status,draw:[]', 'status,draw:[{op:"rect",x:seed % 100,y:progress,w:1,h:1,color:"#ffffff"}]');
  const scenario: Playtest = {
    seed: 42,
    actions: [{ keys: [], frames: 2 }, { keys: ['ArrowRight'], frames: 10 }, { keys: [], frames: 3 }],
    expected: 'won',
  };
  const evidence = await collectValidationEvidence(source, canvas(source), scenario);
  assert.equal(evidence.smoke.finalStatus, 'playing');
  assert.equal(evidence.initialFrame.status, 'playing');
  assert.equal(evidence.lastFrame.status, 'won');
  assert.ok('draw' in evidence.initialFrame && 'draw' in evidence.lastFrame);
  assert.deepEqual(evidence.initialFrame.draw[0], { op: 'rect', x: 42, y: 0, w: 1, h: 1, color: '#ffffff' });
  assert.deepEqual(evidence.lastFrame.draw[0], { op: 'rect', x: 42, y: 2, w: 1, h: 1, color: '#ffffff' });
  assert.deepEqual(evidence.playtest, {
    seed: 42, expected: 'won', actual: 'won', actionsExecuted: 2, framesExecuted: 4,
  });
});
