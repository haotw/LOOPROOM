import { z } from 'zod';

export const PROTOCOL_VERSION = 1;
export const MAX_GAME_BYTES = 256 * 1024;
export const MAX_MANIFEST_BYTES = 32 * 1024;
export const MAX_ASSET_BYTES = 4 * 1024 * 1024;
export const MAX_ASSETS = 8;
export const FIXED_STEP_SECONDS = 1 / 60;
export const FIXED_STEP_MS = FIXED_STEP_SECONDS * 1000;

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

export const manifestSchema = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  gameId: id,
  versionId: id,
  entry: z.strictObject({ path: z.literal('game.js'), sha256: sha256Schema }),
  cover: z.strictObject({ path: z.literal('cover.webp'), sha256: sha256Schema }),
  assets: z.array(z.strictObject({ id, path: z.string().max(108), sha256: sha256Schema })).max(MAX_ASSETS),
  canvas: canvasSchema,
  controls: controlsSchema,
}).superRefine((manifest, ctx) => {
  const assetIds = new Set<string>();
  manifest.assets.forEach((asset, index) => {
    if (asset.path !== `assets/${asset.id}.webp` || assetIds.has(asset.id)) {
      ctx.addIssue({ code: 'custom', path: ['assets', index], message: 'Invalid or duplicated asset reference' });
    }
    assetIds.add(asset.id);
  });
});

export type GameManifest = z.infer<typeof manifestSchema>;

const coordinate = z.number().min(-8192).max(8192);
const extent = z.number().min(0).max(4096);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?(?![\s\S])/);
const point = { x: coordinate, y: coordinate };
const rectangle = { ...point, w: extent, h: extent };
const drawOpSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('rect'), ...rectangle, color }),
  z.strictObject({ op: z.literal('circle'), ...point, r: extent, color }),
  z.strictObject({ op: z.literal('line'), x1: coordinate, y1: coordinate, x2: coordinate, y2: coordinate, width: z.number().min(0.25).max(64), color }),
  z.strictObject({ op: z.literal('text'), ...point, text: z.string().max(160), size: z.number().min(1).max(96), color }),
  z.strictObject({ op: z.literal('image'), assetId: id, ...rectangle }),
]);
const frameSchema = z.strictObject({
  status: z.enum(['playing', 'won', 'lost']),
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
