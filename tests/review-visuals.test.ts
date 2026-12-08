import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import type { CanvasManifest, Frame, SceneFrame, SceneManifest } from '../shared/protocol.ts';
import { renderReviewViewports } from '../server/generation/review-visuals.ts';
import { collectValidationEvidence } from '../server/validate-game.ts';

const sha256 = '0'.repeat(64);
const manifest: CanvasManifest = {
  protocolVersion: 1, gameId: 'game', versionId: 'version', controls: [], assets: [],
  entry: { path: 'game.js', sha256 }, cover: { path: 'cover.webp', sha256 }, canvas: { width: 640, height: 320 },
};

async function unpack(image: Buffer) {
  assert.equal((await sharp(image).metadata()).format, 'webp');
  const { data, info } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const colorAt = (x: number, y: number) => Array.from(data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3));
  return { info, colorAt };
}

test('2D review images preserve aspect, asset pixels, draw order and literal guest text', async () => {
  const asset = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#c319a1' } }).webp({ lossless: true }).toBuffer();
  const initialFrame: Frame = {
    status: 'playing',
    draw: [
      { op: 'rect', x: 0, y: 0, w: 1280, h: 640, color: '#174f35' },
      { op: 'image', assetId: 'tile', x: 60, y: 60, w: 180, h: 180 },
      { op: 'rect', x: 120, y: 120, w: 40, h: 40, color: '#ffad2f' },
      { op: 'text', x: 40, y: 330, size: 40, color: '#ffffff', text: '&<"><rect x="900" y="90" width="100" height="100" fill="#ffffff"/>' },
    ],
  };
  const lastFrame: Frame = { status: 'won', draw: [{ op: 'rect', x: 0, y: 0, w: 1280, h: 640, color: '#316bc4' }] };
  const results = await renderReviewViewports(
    { ...manifest, canvas: { width: 1280, height: 640 }, assets: [{ id: 'tile', path: 'assets/tile.webp', sha256 }] },
    { initialFrame, lastFrame }, [{ id: 'tile', bytes: asset }],
  );
  assert.deepEqual(results.map(({ id }) => id), ['initial-screen', 'last-screen']);
  const start = await unpack(results[0].image);
  const end = await unpack(results[1].image);
  assert.deepEqual([start.info.width, start.info.height], [640, 320]);
  assert.deepEqual(start.colorAt(38, 38), [195, 25, 161]);
  assert.deepEqual(start.colorAt(70, 70), [255, 173, 47]);
  assert.deepEqual(start.colorAt(460, 50), [23, 79, 53]);
  assert.ok(Array.from({length: 120}, (_, x) => start.colorAt(x + 20, 160)).some(([red]) => red > 125));
  assert.deepEqual(end.colorAt(38, 38), [49, 107, 196]);
});

test('3D review images follow the camera and include the crosshair in the projected frame', async () => {
  const scene: SceneManifest = { ...manifest, protocolVersion: 2, scene: { maxObjects: 3 } };
  const initialFrame: SceneFrame = {
    status: 'playing', sky: '#131d39', camera: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, fov: 60 },
    objects: [
      { id: 'box', kind: 'box', color: '#f12022', x: 0, y: 0, z: -4, w: 2, h: 2, d: 2 },
      { id: 'cylinder', kind: 'cylinder', color: '#30f141', x: 2.1, y: 0, z: -4, w: 1, h: 2, d: 1 },
      { id: 'sphere', kind: 'sphere', color: '#2444f1', x: -2.1, y: 0, z: -4, w: 1, h: 1, d: 1 },
    ],
    hud: { objective: 'Walk <here> & try.', crosshair: true },
  };
  const lastFrame: SceneFrame = { ...initialFrame, camera: { ...initialFrame.camera, yaw: Math.PI }, hud: undefined };
  const [initial, last] = await renderReviewViewports(scene, { initialFrame, lastFrame }, []);
  const start = await unpack(initial.image);
  const end = await unpack(last.image);
  const red = start.colorAt(333, 137);
  const green = start.colorAt(465, 165);
  const blue = start.colorAt(174, 165);
  assert.ok(red[0] > 95 && red[1] < 40, red.toString());
  assert.ok(green[1] > 95 && green[0] < 55, green.toString());
  assert.ok(blue[2] > 95 && blue[0] < 45, blue.toString());
  assert.ok(start.colorAt(319, 159).every((channel) => channel > 170));
  assert.deepEqual(end.colorAt(333, 137), [19, 29, 57]);
});

test('review images reject undeclared assets and unvalidated drawing attributes', async () => {
  const empty: Frame = { status: 'playing', draw: [] };
  await assert.rejects(renderReviewViewports(manifest, {
    initialFrame: { ...empty, draw: [{ op: 'image', assetId: 'missing', x: 0, y: 0, w: 5, h: 5 }] },
    lastFrame: empty,
  }, []), /asset/);
  await assert.rejects(renderReviewViewports(manifest, {
    initialFrame: { ...empty, draw: [{ op: 'rect', x: 0, y: 0, w: 5, h: 5, color: 'url(file:///tmp/x)' }] },
    lastFrame: empty,
  }, []), /color/);
});

test('review images use distinct initial and last frames from the QuickJS validator', async () => {
  const scene: SceneManifest = { ...manifest, protocolVersion: 2, scene: { maxObjects: 1 } };
  const camera = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, fov: 60 };
  const rectangle = { op: 'rect', x: 0, y: 0, w: 640, h: 320 };
  const cases = [
    [manifest, { draw: [{ ...rectangle, color: '#294049' }] }, { draw: [{ ...rectangle, color: '#3f8636' }] }],
    [scene, { camera, objects: [], sky: '#294049' }, { camera, objects: [], sky: '#3f8636' }],
  ] as const;
  for (const [base, first, last] of cases) {
    const source = `
      function init() { return JSON.stringify(${JSON.stringify({ ...first, status: 'playing' })}); }
      function tick() { return JSON.stringify(${JSON.stringify({ ...last, status: 'won' })}); }
    `;
    const checkedManifest = { ...base, entry: { ...base.entry, sha256: createHash('sha256').update(source).digest('hex') } };
    const evidence = await collectValidationEvidence(source, checkedManifest);
    const [initialImage, lastImage] = await renderReviewViewports(checkedManifest, evidence, []);
    assert.deepEqual((await unpack(initialImage.image)).colorAt(12, 12), [41, 64, 73]);
    assert.deepEqual((await unpack(lastImage.image)).colorAt(12, 12), [63, 134, 54]);
  }
});
