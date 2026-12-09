import { z } from 'zod';
import { KEY_CODES, MAX_POINTER_DELTA, PROTOCOL_3D_VERSION, PROTOCOL_VERSION, sceneLabelTextSchema, SCENE_HUD_TEXT_LIMIT } from '../../shared/protocol.ts';
import type { GameManifest } from '../../shared/protocol.ts';

export const MAX_PLAYTEST_BYTES = 8 * 1024;
export const MAX_INTERACTION_TEST_BYTES = 48 * 1024;
const MAX_INTERACTION_FRAMES = 120;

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

const replay = {
  seed: z.int().min(0).max(2 ** 31 - 1),
  actions: z.array(actionSchema).min(1).max(8),
};

export const playtestSchema = z.strictObject({
  ...replay,
  expected: z.enum(['won', 'lost']),
});

export type Playtest = z.infer<typeof playtestSchema>;

const sceneId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}(?![\s\S])/);
const direction = z.enum(['increase', 'decrease']);
const hudField = z.enum(['objective', 'detail']);
const checkText = z.string().min(1).max(160);
const changes = z.boolean().optional();
const interactionCheckSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('object-moves'), objectId: sceneId, axis: z.enum(['x', 'y', 'z']), direction }),
  z.strictObject({ type: z.literal('object-screen-moves'), objectId: sceneId, direction: z.enum(['left', 'right']) }),
  z.strictObject({ type: z.literal('object-faces'), objectId: sceneId, towardId: sceneId, originId: sceneId.optional(), changes }),
  z.strictObject({ type: z.literal('distance-changes'), firstId: sceneId, secondId: sceneId, direction }),
  z.strictObject({ type: z.literal('label-equals'), objectId: sceneId, text: sceneLabelTextSchema, changes }),
  z.strictObject({ type: z.literal('hud-includes'), field: hudField, text: z.string().min(1).max(SCENE_HUD_TEXT_LIMIT.detail), changes })
    .refine(({ field, text }) => text.length <= SCENE_HUD_TEXT_LIMIT[field], { path: ['text'] }),
  z.strictObject({ type: z.literal('hud-number-changes'), field: hudField, index: z.int().min(0).max(15).optional(), direction }),
  z.strictObject({ type: z.literal('canvas-text-includes'), text: checkText, changes }),
]);

export const interactionTestsSchema = z.array(z.strictObject({
  ...replay,
  name: z.string().trim().min(1).max(64),
  checks: z.array(interactionCheckSchema).min(1).max(6),
}).refine(
  ({ actions }) => actions.reduce((frames, action) => frames + action.frames, 0) <= MAX_INTERACTION_FRAMES,
  { path: ['actions'], message: 'Up to 120 frames per interaction test are supported.' },
)).max(3);

export type InteractionTest = z.infer<typeof interactionTestsSchema>[number];
export type InteractionCheck = InteractionTest['checks'][number];

function checkActions(actions: Playtest['actions'], manifest: GameManifest, label: string) {
  actions.forEach(({ click, look }, index) => {
    const step = label + ' action ' + (index + 1);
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
}

export function checkPlaytest(value: unknown, manifest: GameManifest): Playtest {
  const result = playtestSchema.parse(value);
  checkActions(result.actions, manifest, 'Playtest');
  return result;
}

export function interactionProtocolIssue(test: InteractionTest, protocol: GameManifest['protocolVersion']): string | undefined {
  const isCanvas = protocol === PROTOCOL_VERSION;
  if (test.actions.some(action => isCanvas ? action.look : action.click)) {
    return isCanvas ? 'relative pointer input requires the 3D protocol' : 'absolute pointer input requires the 2D protocol';
  }
  const wrongCheck = test.checks.find(check => (check.type === 'canvas-text-includes') !== isCanvas);
  if (wrongCheck) return 'check ' + wrongCheck.type + ' requires the ' + (isCanvas ? '3D' : '2D') + ' protocol';
}

export function checkInteractionTests(value: unknown, manifest: GameManifest): InteractionTest[] {
  const tests = interactionTestsSchema.parse(value);
  for (const test of tests) {
    const label = 'Interaction test ' + JSON.stringify(test.name);
    const issue = interactionProtocolIssue(test, manifest.protocolVersion);
    if (issue) throw new Error(label + ': ' + issue + '.');
    checkActions(test.actions, manifest, label);
  }
  if (Buffer.byteLength(JSON.stringify(tests)) > MAX_INTERACTION_TEST_BYTES) {
    throw new Error('Interaction tests exceed their size limit.');
  }
  return tests;
}
