import assert from 'node:assert/strict';
import test from 'node:test';
import * as protocol from '../shared/protocol.ts';

const assetIds = new Set(['pattern']);
const box = { id: 'sign', kind: 'box', x: 0, y: 0, z: -4, w: 3, h: 1, d: 2, color: '#132A41' };
const frame = {
  status: 'playing',
  camera: { x: 0, y: 1, z: 2, yaw: 0, pitch: 0, fov: 60 },
  sky: '#101820',
};

function parseObject(object: unknown) {
  return protocol.parseSceneFrame({ ...frame, objects: [object] }, assetIds, 1).objects[0];
}

test('scene headings turn local -Z toward the supplied horizontal direction', () => {
  const directions = [
    { forward: { x: 0, z: -2 }, yaw: 0 },
    { forward: { x: 2, z: 0 }, yaw: Math.PI / 2 },
    { forward: { x: 0, z: 2 }, yaw: Math.PI },
    { forward: { x: -2, z: 0 }, yaw: -Math.PI / 2 },
    { forward: { x: 1, z: -1 }, yaw: Math.PI / 4 },
  ];
  for (const { forward, yaw } of directions) {
    const object = parseObject({ ...box, forward });
    assert.deepEqual(object.forward, forward);
    assert.equal(protocol.sceneObjectYaw(object), yaw);
  }
  assert.equal(protocol.sceneObjectYaw(parseObject({ ...box, yaw: 1.2 })), 1.2);
  assert.equal(protocol.sceneObjectYaw(parseObject(box)), 0);
});

test('scene headings require one valid orientation', () => {
  for (const forward of [
    { x: 0, z: -0 },
    { x: 101, z: 0 },
    { x: 1, z: Infinity },
    { x: NaN, z: 1 },
    { x: 1, y: 0, z: 0 },
    { x: 1 },
  ]) {
    assert.throws(() => parseObject({ ...box, forward }), /objects\.0\.forward/);
  }
  assert.throws(() => parseObject({ ...box, yaw: 0, forward: { x: 1, z: 0 } }), /objects\.0\.forward/);
});

test('box labels preserve surface text and can share an object with an image', () => {
  for (const face of ['front', 'top']) {
    const label = { text: '出口 A', face, color: '#A3FFBD' };
    const object = parseObject({ ...box, label, assetId: 'pattern' });
    assert.deepEqual(object.label, label);
    assert.equal(object.assetId, 'pattern');
  }
  const object = parseObject({ ...box, label: { text: ' EXIT ', face: 'front' } });
  assert.deepEqual(object.label, { text: 'EXIT', face: 'front' });
});

test('scene labels reject unsupported surfaces, text and colors', () => {
  for (const label of [
    { text: 'EXIT', face: 'side' },
    { text: '', face: 'front' },
    { text: '  ', face: 'front' },
    { text: 'A'.repeat(33), face: 'top' },
    { text: 'EXIT\nONLY', face: 'top' },
    { text: 'EXIT', face: 'front', color: '#a2cdff00' },
    { text: 'EXIT', face: 'front', assetId: 'pattern' },
  ]) {
    assert.throws(() => parseObject({ ...box, label }), /objects\.0\.label/);
  }
  for (const kind of ['sphere', 'cylinder']) {
    assert.throws(() => parseObject({ ...box, kind, label: { text: 'EXIT', face: 'front' } }), /objects\.0\.label/);
  }
});
