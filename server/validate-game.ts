import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MAX_GAME_BYTES, manifestSchema } from '../shared/protocol.ts';
import type { AbsolutePointerInput, AnyFrame, GameManifest, KeyCode, PointerInput } from '../shared/protocol.ts';
import { checkInteractionTests, checkPlaytest } from './generation/playtest.ts';
import type { InteractionCheck, InteractionTest, Playtest } from './generation/playtest.ts';

const VALIDATOR_TIMEOUT_MS = 6_000;
const MAX_REPLY_BYTES = 8 * 1024;
// Each parsed frame starts as at most 64 Ki UTF-16 code units. Interaction evidence can return four frames and compact reports.
const MAX_EVIDENCE_REPLY_BYTES = 512 * 1024;
const MAX_INTERACTION_EVIDENCE_REPLY_BYTES = 1024 * 1024;

export type RunStatus = AnyFrame['status'];
export type ValidationInput = { keys: KeyCode[]; pointer?: PointerInput | AbsolutePointerInput };
export type InteractionReplayEvidence = {
  name: string;
  seed: number;
  initialStatus: RunStatus;
  finalStatus: RunStatus;
  actions: InteractionTest['actions'];
  actionsExecuted: number;
  framesExecuted: number;
  checks: InteractionCheck[];
  observations: string[];
};
export type ValidationEvidence = {
  initialFrame: AnyFrame;
  lastFrame: AnyFrame;
  smoke: { seed: number; initialStatus: RunStatus; finalStatus: RunStatus; inputs: ValidationInput[] };
  playtest?: { seed: number; expected: 'won' | 'lost'; actual: RunStatus; actionsExecuted: number; framesExecuted: number };
  interactionTests?: InteractionReplayEvidence[];
  interactionFrames?: { before: AnyFrame; after: AnyFrame };
};

export async function validateGame(
  source: string, manifest: GameManifest, playtest?: Playtest, interactionTests?: InteractionTest[],
): Promise<void> {
  await runValidation(source, manifest, playtest, interactionTests, false);
}

export async function collectValidationEvidence(
  source: string, manifest: GameManifest, playtest?: Playtest, interactionTests?: InteractionTest[],
): Promise<ValidationEvidence> {
  const evidence = await runValidation(source, manifest, playtest, interactionTests, true);
  if (!evidence) throw new Error('Game validator returned no playback evidence.');
  return evidence;
}

async function runValidation(
  source: string, manifest: GameManifest, playtest: Playtest | undefined,
  interactionTests: InteractionTest[] | undefined, captureEvidence: boolean,
) {
  const checkedManifest = manifestSchema.parse(manifest);
  const checkedPlaytest = playtest === undefined ? undefined : checkPlaytest(playtest, checkedManifest);
  const checkedInteractions = interactionTests === undefined ? undefined : checkInteractionTests(interactionTests, checkedManifest);
  const maxReplyBytes = !captureEvidence ? MAX_REPLY_BYTES
    : checkedInteractions?.length ? MAX_INTERACTION_EVIDENCE_REPLY_BYTES : MAX_EVIDENCE_REPLY_BYTES;
  if (Buffer.byteLength(source) > MAX_GAME_BYTES) throw new Error('The game source exceeds its size limit.');
  const digest = createHash('sha256').update(source).digest('hex');
  if (digest !== checkedManifest.entry.sha256) throw new Error('The game source does not match its manifest digest.');

  const entry = fileURLToPath(new URL('./validator-child.ts', import.meta.url));
  const childEnvironment = process.platform === 'win32' && process.env.SystemRoot
    ? { SystemRoot: process.env.SystemRoot }
    : {};
  return new Promise<ValidationEvidence | undefined>((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=96', entry], {
      env: childEnvironment, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const parts: Buffer[] = [];
    let replySize = 0;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Game validation exceeded its time limit.'));
    }, VALIDATOR_TIMEOUT_MS);
    child.stdin.on('error', () => {}); // The child may close stdin after a failure.
    child.stdout.on('data', (part: Buffer) => {
      replySize += part.length;
      if (replySize > maxReplyBytes) {
        child.kill('SIGKILL');
        reject(new Error('Game validator returned an oversized result.'));
        return;
      }
      parts.push(part);
    });
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('The game validator could not start.'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error('The game validator stopped unexpectedly.'));
        return;
      }
      try {
        const result: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (typeof result === 'object' && result !== null) {
          if ('ok' in result && result.ok === true) {
            resolve(captureEvidence && 'evidence' in result ? result.evidence as ValidationEvidence : undefined);
            return;
          }
          if ('error' in result && typeof result.error === 'string') {
            reject(new Error(result.error));
            return;
          }
        }
      } catch {
        // A malformed reply is a validator failure.
      }
      reject(new Error('Game validator returned an invalid result.'));
    });
    child.stdin.end(JSON.stringify({
      source, manifest: checkedManifest, playtest: checkedPlaytest, interactionTests: checkedInteractions, captureEvidence,
    }));
  });
}
