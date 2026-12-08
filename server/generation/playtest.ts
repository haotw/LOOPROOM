import { z } from 'zod';
import { KEY_CODES, MAX_POINTER_DELTA, PROTOCOL_3D_VERSION, PROTOCOL_VERSION } from '../../shared/protocol.ts';
import type { GameManifest } from '../../shared/protocol.ts';

export const MAX_PLAYTEST_BYTES = 8 * 1024;

const actionSchema = z.strictObject({
  keys: z.array(z.enum(KEY_CODES)).max(16),
  frames: z.int().min(1).max(30),
  click: z.strictObject({
    x: z.number().min(0).max(1280),
    y: z.number().min(0).max(960),
  }).optional(),
  look: z.strictObject({
    dx: z.number().min(-MAX_POINTER_DELTA).max(MAX_POINTER_DELTA),
    dy: z.number().min(-MAX_POINTER_DELTA).max(MAX_POINTER_DELTA),
    primary: z.boolean(),
  }).optional(),
}).refine((action) => !action.click || !action.look, { message: 'Supply either click or look for an action.' });

export const playtestSchema = z.strictObject({
  seed: z.int().min(0).max(2 ** 31 - 1),
  actions: z.array(actionSchema).min(1).max(8),
  expected: z.enum(['won', 'lost']),
});

export type Playtest = z.infer<typeof playtestSchema>;

export function checkPlaytest(value: unknown, manifest: GameManifest): Playtest {
  const result = playtestSchema.parse(value);
  result.actions.forEach(({ click, look }, index) => {
    const step = 'Playtest action ' + (index + 1);
    if (click) {
      if (manifest.protocolVersion !== PROTOCOL_VERSION || manifest.pointer !== 'absolute') {
        throw new Error(step + ' requires a 2D canvas with absolute pointer input.');
      }
      if (click.x >= manifest.canvas.width || click.y >= manifest.canvas.height) {
        throw new Error(step + ' clicks outside the game canvas.');
      }
    }
    if (look && manifest.protocolVersion !== PROTOCOL_3D_VERSION) {
      throw new Error(step + ' requires relative pointer input from the 3D protocol.');
    }
  });
  return result;
}
