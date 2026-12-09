import { z } from 'zod';

export const PROTOCOL_VERSION = 1;
export const PROTOCOL_3D_VERSION = 2;
export const MAX_GAME_BYTES = 256 * 1024;
export const MAX_MANIFEST_BYTES = 32 * 1024;
export const MAX_ASSET_BYTES = 4 * 1024 * 1024;
export const MAX_ASSETS = 8;
export const MAX_SCENE_OBJECTS = 128;
export const MAX_POINTER_DELTA = 160;
export const FIXED_STEP_SECONDS = 1 / 60;
export const FIXED_STEP_MS = FIXED_STEP_SECONDS * 1000;

export type PointerInput = { dx: number; dy: number; primary: boolean };
export type AbsolutePointerInput = { x: number; y: number; primary: boolean };

const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((letter) => `Key${letter}` as const);
const digits = '0123456789'.split('').map((digit) => `Digit${digit}` as const);
export const KEY_CODES = [
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'Enter', 'Escape', ...letters, ...digits,
] as const;
const keyCodeSchema = z.enum(KEY_CODES);
export type KeyCode = z.infer<typeof keyCodeSchema>;
const keys: ReadonlySet<string> = new Set(KEY_CODES);

export function isKeyCode(value: string): value is KeyCode {
  return keys.has(value);
}

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}(?![\s\S])/);
export const sha256Schema = z.string().length(64).regex(/^[a-f0-9]{64}$/);
export const controlsSchema = z.array(z.strictObject({ key: keyCodeSchema, label: z.string().min(1).max(70) })).max(16);
export const canvasSchema = z.strictObject({ width: z.int().min(160).max(1280), height: z.int().min(120).max(960) });

const commonManifest = {
  gameId: id,
  versionId: id,
  entry: z.strictObject({ path: z.literal('game.js'), sha256: sha256Schema }),
  cover: z.strictObject({ path: z.literal('cover.webp'), sha256: sha256Schema }),
  assets: z.array(z.strictObject({ id, path: z.string().max(108), sha256: sha256Schema })).max(MAX_ASSETS),
  canvas: canvasSchema,
  controls: controlsSchema,
};
const canvasManifestSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  ...commonManifest,
  pointer: z.literal('absolute').optional(),
});
const sceneManifestSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_3D_VERSION),
  ...commonManifest,
  scene: z.strictObject({ maxObjects: z.int().min(1).max(MAX_SCENE_OBJECTS) }),
});

export const manifestSchema = z.discriminatedUnion('protocolVersion', [canvasManifestSchema, sceneManifestSchema]).superRefine((manifest, ctx) => {
  const assetIds = new Set<string>();
  manifest.assets.forEach((asset, index) => {
    if (asset.path !== `assets/${asset.id}.webp` || assetIds.has(asset.id)) {
      ctx.addIssue({ code: 'custom', path: ['assets', index], message: 'Invalid or duplicated asset reference' });
    }
    assetIds.add(asset.id);
  });
});

export type CanvasManifest = z.infer<typeof canvasManifestSchema>;
export type SceneManifest = z.infer<typeof sceneManifestSchema>;
export type GameManifest = z.infer<typeof manifestSchema>;

const coordinate = z.number().min(-8192).max(8192);
const extent = z.number().min(0).max(4096);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?(?![\s\S])/);
const point = { x: coordinate, y: coordinate };
const status = z.enum(['playing', 'won', 'lost']);
const rectangle = { ...point, w: extent, h: extent };
const drawOpSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('rect'), ...rectangle, color }),
  z.strictObject({ op: z.literal('circle'), ...point, r: extent, color }),
  z.strictObject({ op: z.literal('line'), x1: coordinate, y1: coordinate, x2: coordinate, y2: coordinate, width: z.number().min(0.25).max(64), color }),
  z.strictObject({ op: z.literal('text'), ...point, text: z.string().max(160), size: z.number().min(1).max(96), color }),
  z.strictObject({ op: z.literal('image'), assetId: id, ...rectangle }),
]);
const frameSchema = z.strictObject({
  status,
  draw: z.array(drawOpSchema).max(256),
});

export type Frame = z.infer<typeof frameSchema>;

export function parseFrame(value: unknown, assetIds: ReadonlySet<string>): Frame {
  // Reject oversized draw lists before running the schema across their elements.
  if (typeof value === 'object' && value !== null && 'draw' in value && Array.isArray(value.draw) && value.draw.length > 256) {
    throw new Error('A frame can contain up to 256 draw commands.');
  }
  const result = frameSchema.safeParse(value);
  if (!result.success) {
    const field = result.error.issues[0]?.path.join('.');
    throw new Error(field ? `Invalid frame field ${field}.` : 'Invalid frame structure.');
  }
  for (const command of result.data.draw) {
    if (command.op === 'image' && !assetIds.has(command.assetId)) {
      throw new Error('A frame references an asset missing from the manifest.');
    }
  }
  return result.data;
}

const sceneCoordinate = z.number().min(-256).max(256);
const scenePoint = { x: sceneCoordinate, y: sceneCoordinate, z: sceneCoordinate };
const sceneExtent = z.number().positive().max(96);
const sceneColor = z.string().regex(/^#[0-9A-Fa-f]{6}(?![\s\S])/);
const headingComponent = z.number().min(-100).max(100);
export const sceneLabelTextSchema = z.string().trim().min(1).max(32).regex(/^[^\u0000-\u001F\u007F-\u009F\u2028\u2029]+$/u);
export const SCENE_HUD_TEXT_LIMIT = { objective: 160, detail: 240 } as const;
const sceneObjectSchema = z.strictObject({
  id,
  kind: z.enum(['box', 'sphere', 'cylinder']),
  ...scenePoint,
  w: sceneExtent,
  h: sceneExtent,
  d: sceneExtent,
  yaw: z.number().optional(),
  forward: z.strictObject({ x: headingComponent, z: headingComponent }).optional(),
  color: sceneColor,
  assetId: id.optional(),
  label: z.strictObject({
    text: sceneLabelTextSchema,
    face: z.enum(['front', 'top']),
    color: sceneColor.optional(),
  }).optional(),
}).superRefine(({ kind, yaw, forward, label }, ctx) => {
  if (forward && (yaw !== undefined || (forward.x === 0 && forward.z === 0))) {
    ctx.addIssue({ code: 'custom', path: ['forward'], message: 'Use yaw or a nonzero forward direction.' });
  }
  if (label && kind !== 'box') {
    ctx.addIssue({ code: 'custom', path: ['label'], message: 'Surface labels require a box.' });
  }
});

const sceneFrameSchema = z.strictObject({
  status,
  camera: z.strictObject({
    ...scenePoint,
    yaw: z.number(),
    pitch: z.number().min(-Math.PI / 2).max(Math.PI / 2),
    fov: z.number().min(30).max(110),
  }),
  sky: sceneColor,
  objects: z.array(sceneObjectSchema).max(MAX_SCENE_OBJECTS),
  hud: z.strictObject({
    objective: z.string().max(SCENE_HUD_TEXT_LIMIT.objective),
    detail: z.string().max(SCENE_HUD_TEXT_LIMIT.detail).optional(),
    crosshair: z.boolean().optional(),
    flash: z.boolean().optional(),
  }).optional(),
});

export type SceneObject = z.infer<typeof sceneObjectSchema>;
export type SceneFrame = z.infer<typeof sceneFrameSchema>;
export type AnyFrame = Frame | SceneFrame;

// The renderer rotates local -Z towards forward, with positive yaw turning towards +X.
export function sceneObjectYaw({ yaw, forward }: SceneObject): number {
  return forward ? Math.atan2(forward.x, -forward.z) : yaw ?? 0;
}

export function parseSceneFrame(value: unknown, assetIds: ReadonlySet<string>, maxObjects: number): SceneFrame {
  if (typeof value === 'object' && value !== null && 'objects' in value && Array.isArray(value.objects) && value.objects.length > maxObjects) {
    throw new Error(`A scene frame can contain up to ${maxObjects} objects.`);
  }
  const result = sceneFrameSchema.safeParse(value);
  if (!result.success) {
    const field = result.error.issues[0]?.path.join('.');
    throw new Error(field ? `Invalid scene frame field ${field}.` : 'Invalid scene frame structure.');
  }
  const objectIds = new Set<string>();
  for (const object of result.data.objects) {
    if (objectIds.has(object.id)) throw new Error('A scene frame has duplicate object IDs.');
    if (object.assetId !== undefined && !assetIds.has(object.assetId)) {
      throw new Error('A scene frame references an asset missing from the manifest.');
    }
    objectIds.add(object.id);
  }
  return result.data;
}
