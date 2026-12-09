import sharp from 'sharp';
import { manifestSchema, MAX_ASSET_BYTES, parseFrame, parseSceneFrame, PROTOCOL_3D_VERSION, sceneObjectYaw } from '../../shared/protocol.ts';
import type { Frame, GameManifest, SceneFrame } from '../../shared/protocol.ts';
import { sceneViewProjection } from '../../web/player/draw-scene.ts';
import { webpSize } from '../../web/player/load-game.ts';
import type { ValidationEvidence } from '../validate-game.ts';

const MAX_SIDE = 640;
const NEAR_PLANE = 0.05;
type Size = GameManifest['canvas'];
type Point = [x: number, y: number, z: number];
type ClipPoint = [x: number, y: number, depth: number];
type SceneObject = SceneFrame['objects'][number];
type ReviewFrames = Pick<ValidationEvidence, 'initialFrame' | 'lastFrame' | 'interactionFrames'>;
type ReviewAsset = { id: string; bytes: Buffer };
type ReviewImageId = 'initial-screen' | 'last-screen' | 'interaction-1-before' | 'interaction-1-after';
type ReviewImage = { id: ReviewImageId; image: Buffer };

function escapeText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '\uFFFD')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function paint(color: string, property = 'fill'): string {
  const rgb = color.slice(0, 7);
  const opacity = color.length === 9 ? Number.parseInt(color.slice(7), 16) / 255 : 1;
  return `${property}="${rgb}" ${property}-opacity="${opacity}"`;
}

function text(x: number, y: number, size: number, color: string, value: string): string {
  return `<text x="${x}" y="${y}" font-family="sans-serif" font-size="${size}" ${paint(color)}>${escapeText(value)}</text>`;
}

function svg(body: string, size: Size, view = size): Buffer {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
    width="${size.width}" height="${size.height}" viewBox="0 0 ${view.width} ${view.height}" preserveAspectRatio="none">${body}</svg>`);
}

async function createAssetDefinitions(usedIds: ReadonlySet<string>, assets: ReadonlyArray<ReviewAsset>) {
  const bytesById = new Map(assets.map(({ id, bytes }) => [id, bytes]));
  const definitions = await Promise.all([...usedIds].map(async (id) => {
    const bytes = bytesById.get(id);
    if (!bytes || bytes.length > MAX_ASSET_BYTES) throw new Error('A review frame asset is missing or oversized.');
    // Check the bounded WebP bitstream before giving it to the native decoder.
    webpSize(bytes);
    const png = await sharp(bytes, { limitInputPixels: 2048 ** 2 })
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    return [id, `<image id="asset-${id}" width="1" height="1" preserveAspectRatio="none" xlink:href="data:image/png;base64,${png.toString('base64')}"/>`] as const;
  }));
  return new Map(definitions);
}

function canvasSvg(frame: Frame, definitions: ReadonlyMap<string, string>, size: Size, canvas: Size): Buffer {
  const assetIds = new Set<string>();
  const drawing = frame.draw.map((operation) => {
    switch (operation.op) {
      case 'rect':
        return `<rect x="${operation.x}" y="${operation.y}" width="${operation.w}" height="${operation.h}" ${paint(operation.color)}/>`;
      case 'circle':
        return `<circle cx="${operation.x}" cy="${operation.y}" r="${operation.r}" ${paint(operation.color)}/>`;
      case 'line':
        return `<line x1="${operation.x1}" y1="${operation.y1}" x2="${operation.x2}" y2="${operation.y2}"
          stroke-width="${operation.width}" ${paint(operation.color, 'stroke')}/>`;
      case 'text':
        return text(operation.x, operation.y, operation.size, operation.color, operation.text);
      case 'image':
        if (operation.w === 0 || operation.h === 0) return '';
        assetIds.add(operation.assetId);
        return `<use xlink:href="#asset-${operation.assetId}" transform="translate(${operation.x} ${operation.y}) scale(${operation.w} ${operation.h})"/>`;
    }
  });
  const usedDefinitions = [...assetIds].map((id) => definitions.get(id)).join('');
  return svg(`<defs>${usedDefinitions}</defs><rect width="100%" height="100%" fill="#111310"/>${drawing.join('')}`, size, canvas);
}

const boxCorners: Point[] = [
  [-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [-0.5, 0.5, -0.5],
  [-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5],
];
const boxFaces = [[3, 2, 1, 0], [4, 5, 6, 7], [0, 4, 7, 3], [5, 1, 2, 6], [7, 6, 2, 3], [0, 1, 5, 4]]
  .map((indices) => indices.map((index) => boxCorners[index]));

function makeRoundFaces(kind: 'sphere' | 'cylinder'): Point[][] {
  const segments = 12;
  const rings = kind === 'sphere' ? 6 : 1;
  const points = Array.from({ length: rings + 1 }, (_, ring) => {
    const phi = ring * Math.PI / rings;
    const radius = kind === 'sphere' ? Math.sin(phi) / 2 : 0.5;
    const y = kind === 'sphere' ? Math.cos(phi) / 2 : 0.5 - ring;
    return Array.from({ length: segments }, (_, segment): Point => {
      const theta = segment * 2 * Math.PI / segments;
      return [radius * Math.cos(theta), y, radius * Math.sin(theta)];
    });
  });
  const faces: Point[][] = [];
  for (let ring = 0; ring < rings; ring++) {
    for (let segment = 0; segment < segments; segment++) {
      const next = (segment + 1) % segments;
      const top = points[ring];
      const bottom = points[ring + 1];
      const face = [top[segment], top[next], bottom[next], bottom[segment]];
      if (kind === 'sphere' && ring === 0) face.splice(1, 1);
      if (kind === 'sphere' && ring === rings - 1) face.pop();
      faces.push(face);
    }
  }
  if (kind === 'cylinder') faces.push([...points[0]].reverse(), points[1]);
  return faces;
}
const objectFaces = { box: boxFaces, sphere: makeRoundFaces('sphere'), cylinder: makeRoundFaces('cylinder') };

function clipToNearPlane(points: ClipPoint[]): ClipPoint[] {
  const clipped: ClipPoint[] = [];
  for (const [index, current] of points.entries()) {
    const previous = points[(index + points.length - 1) % points.length];
    const inside = current[2] >= NEAR_PLANE;
    if (inside !== (previous[2] >= NEAR_PLANE)) {
      const amount = (NEAR_PLANE - previous[2]) / (current[2] - previous[2]);
      clipped.push([
        previous[0] + (current[0] - previous[0]) * amount,
        previous[1] + (current[1] - previous[1]) * amount,
        NEAR_PLANE,
      ]);
    }
    if (inside) clipped.push(current);
  }
  return clipped;
}

function shade(color: string, [a, b, c]: Point[]): string {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const x = ab[1] * ac[2] - ab[2] * ac[1];
  const y = ab[2] * ac[0] - ab[0] * ac[2];
  const z = ab[0] * ac[1] - ab[1] * ac[0];
  const length = Math.hypot(x, y, z) || 1;
  const key = Math.max((-0.39 * x + 0.83 * y + 0.40 * z) / length, 0);
  const fill = Math.max((0.59 * x + 0.20 * y - 0.78 * z) / length, 0);
  const light = Math.min(1, 0.52 + 0.47 * key + 0.16 * fill);
  return '#' + [1, 3, 5].map((offset) => Math.round(Number.parseInt(color.slice(offset, offset + 2), 16) * light)
    .toString(16).padStart(2, '0')).join('');
}

function projectObject(object: SceneObject, matrix: Float32Array, { width, height }: Size) {
  const yaw = sceneObjectYaw(object);
  const cs = Math.cos(yaw);
  const sn = Math.sin(yaw);
  const toWorld = ([px, py, pz]: Point): Point => {
    const x = px * object.w;
    const z = pz * object.d;
    return [object.x + cs * x - sn * z, object.y + py * object.h, object.z + sn * x + cs * z];
  };
  const toClip = ([x, y, z]: Point): ClipPoint => [
    matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
    matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
    matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15],
  ];
  const toScreen = ([x, y, depth]: ClipPoint) => [(1 + x / depth) * width / 2, (1 - y / depth) * height / 2];
  const polygons: { depth: number; tag: string }[] = [];
  for (const [faceIndex, face] of objectFaces[object.kind].entries()) {
    const world = face.map(toWorld);
    const clip = world.map(toClip);
    const clipped = clipToNearPlane(clip);
    if (clipped.length < 3) continue;
    const projected = clipped.map(toScreen);
    const signedArea = projected.reduce((area, [x, y], index) => {
      const [nextX, nextY] = projected[(index + 1) % projected.length];
      return area + x * nextY - y * nextX;
    }, 0);
    if (signedArea >= 0) continue;
    const depth = clipped.reduce((total, point) => total + point[2], 0) / clipped.length;
    const points = projected.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
    const surface = `<polygon points="${points}" fill="${shade(object.color, world)}"/>`;
    const label = object.label;
    const labelFace = label?.face === 'top' ? 4 : 1;
    if (!label || faceIndex !== labelFace || clip.some(point => point[2] < NEAR_PLANE)) {
      polygons.push({ depth, tag: surface });
      continue;
    }
    const top = label.face === 'top';
    const [[cx, cy], [rx, ry], [bx, by]] = (top
      ? [[0, 0.5, 0], [0.5, 0.5, 0], [0, 0.5, 0.5]]
      : [[0, 0, 0.5], [0.5, 0, 0.5], [0, -0.5, 0.5]]
    ).map(point => toScreen(toClip(toWorld(point as Point))));
    const labelHeight = top ? object.d : object.h;
    const fontSize = Math.min(labelHeight * 0.58, object.w * 0.9 / [...label.text].length);
    const transform = [2 * (rx - cx) / object.w, 2 * (ry - cy) / object.w,
      2 * (bx - cx) / labelHeight, 2 * (by - cy) / labelHeight, cx, cy].join(' ');
    const glyphs = `<text x="0" y="0" text-anchor="middle" dominant-baseline="central" font-family="sans-serif" font-weight="600" font-size="${fontSize}" transform="matrix(${transform})" ${paint(label.color ?? '#FFFFFF')}>${escapeText(label.text)}</text>`;
    polygons.push({ depth, tag: surface + glyphs });
  }
  return polygons;
}

function sceneHud(frame: SceneFrame, { width, height }: Size): string {
  const hud = frame.hud;
  if (!hud) return '';
  const centerX = width / 2;
  const centerY = height / 2;
  const pieces: string[] = [];
  if (hud.objective || hud.detail) {
    const maxChars = Math.max(12, Math.floor((width - 30) / 13));
    const lines = [hud.objective, hud.detail ?? ''].flatMap((label) => {
      const chars = [...label];
      return Array.from({ length: Math.ceil(chars.length / maxChars) }, (_, index) =>
        chars.slice(index * maxChars, (index + 1) * maxChars).join(''));
    }).slice(0, Math.max(1, Math.floor((height - 26) / 17)));
    pieces.push(`<rect x="8" y="8" width="${width - 16}" height="${lines.length * 17 + 10}" fill="#0c110f" fill-opacity=".85"/>`);
    lines.forEach((line, index) => pieces.push(text(15, 25 + index * 17, 13, '#f6f8ef', line)));
  }
  if (hud.crosshair) {
    pieces.push(`<path d="M ${centerX - 5} ${centerY} h 10 M ${centerX} ${centerY - 5} v 10" stroke="white" stroke-width="2"/>`);
  }
  if (hud.flash) {
    pieces.push(`<rect x="2" y="2" width="${width - 4}" height="${height - 4}" fill="none" stroke="#d4f76a" stroke-width="4"/>`);
  }
  return pieces.join('');
}

function sceneSvg(frame: SceneFrame, size: Size, canvas: Size): Buffer {
  // Reuse the player's camera. Solid faces, face depth ordering and flat lighting give an offline approximation of WebGL.
  const matrix = sceneViewProjection(frame.camera, canvas.width / canvas.height);
  const polygons = frame.objects.flatMap((object) => projectObject(object, matrix, size)).sort((a, b) => b.depth - a.depth);
  return svg(`<rect width="100%" height="100%" fill="${frame.sky}"/>${polygons.map(({ tag }) => tag).join('')}${sceneHud(frame, size)}`, size);
}

export async function renderReviewViewports(
  manifest: GameManifest, evidence: ReviewFrames, assets: ReadonlyArray<ReviewAsset>,
): Promise<ReviewImage[]> {
  const checked = manifestSchema.parse(manifest);
  const assetIds = new Set(checked.assets.map(({ id }) => id));
  const { canvas } = checked;
  const scale = Math.min(1, MAX_SIDE / Math.max(canvas.width, canvas.height));
  const size = { width: Math.round(canvas.width * scale), height: Math.round(canvas.height * scale) };
  const ids: ReviewImageId[] = ['initial-screen', 'last-screen'];
  const frames = [evidence.initialFrame, evidence.lastFrame];
  if (evidence.interactionFrames) {
    ids.push('interaction-1-before', 'interaction-1-after');
    frames.push(evidence.interactionFrames.before, evidence.interactionFrames.after);
  }
  let images: Buffer[];
  if (checked.protocolVersion === PROTOCOL_3D_VERSION) {
    images = frames.map((frame) => sceneSvg(parseSceneFrame(frame, assetIds, checked.scene.maxObjects), size, canvas));
  } else {
    const checkedFrames = frames.map((frame) => parseFrame(frame, assetIds));
    const usedIds = new Set<string>();
    for (const { draw } of checkedFrames) {
      for (const command of draw) {
        if (command.op === 'image' && command.w !== 0 && command.h !== 0) usedIds.add(command.assetId);
      }
    }
    const definitions = await createAssetDefinitions(usedIds, assets);
    images = checkedFrames.map((frame) => canvasSvg(frame, definitions, size, canvas));
  }
  return Promise.all(images.map(async (image, index) => ({
    id: ids[index], image: await sharp(image).webp({ lossless: true }).toBuffer(),
  })));
}
