import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MAX_GAME_BYTES, manifestSchema } from '../shared/protocol.ts';
import type { GameManifest } from '../shared/protocol.ts';
import { checkPlaytest } from './generation/playtest.ts';
import type { Playtest } from './generation/playtest.ts';

const VALIDATOR_TIMEOUT_MS = 6_000;
const MAX_REPLY_BYTES = 2_048;

export async function validateGame(source: string, manifest: GameManifest, playtest?: Playtest): Promise<void> {
  const checkedManifest = manifestSchema.parse(manifest);
  const checkedPlaytest = playtest === undefined ? undefined : checkPlaytest(playtest, checkedManifest);
  if (Buffer.byteLength(source) > MAX_GAME_BYTES) throw new Error('The game source exceeds its size limit.');
  const digest = createHash('sha256').update(source).digest('hex');
  if (digest !== checkedManifest.entry.sha256) throw new Error('The game source does not match its manifest digest.');

  const entry = fileURLToPath(new URL('./validator-child.ts', import.meta.url));
  const childEnvironment = process.platform === 'win32' && process.env.SystemRoot
    ? { SystemRoot: process.env.SystemRoot }
    : {};
  await new Promise<void>((resolve, reject) => {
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
      if (replySize > MAX_REPLY_BYTES) {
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
            resolve();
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
    child.stdin.end(JSON.stringify({ source, manifest: checkedManifest, playtest: checkedPlaytest }));
  });
}
