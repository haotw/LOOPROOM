import { MAX_GAME_BYTES, MAX_MANIFEST_BYTES, PROTOCOL_3D_VERSION, manifestSchema } from '../shared/protocol.ts';
import type { AbsolutePointerInput, GameManifest, KeyCode, PointerInput } from '../shared/protocol.ts';
import { checkPlaytest, MAX_PLAYTEST_BYTES } from './generation/playtest.ts';
import type { Playtest } from './generation/playtest.ts';
import { createGameRuntime } from '../shared/runtime.ts';

// JSON may escape each source byte as a six-byte unicode sequence.
const maxInputBytes = MAX_GAME_BYTES * 6 + MAX_MANIFEST_BYTES + MAX_PLAYTEST_BYTES;

async function runPlaytest(source: string, manifest: GameManifest, playtest: Playtest) {
  // A fresh guest matches the player's first launch, with no state from the baseline probes.
  const runtime = await createGameRuntime(source, manifest);
  try {
    const initial = runtime.init(playtest.seed);
    if (initial.status !== 'playing') {
      throw new Error('Playtest expected ' + playtest.expected + ' after input but started ' + initial.status + '.');
    }

    let actionIndex = 0;
    let frames = 0;
    for (const action of playtest.actions) {
      actionIndex++;
      const pointer = action.click ? { ...action.click, primary: true } : action.look;
      for (frames = 1; frames <= action.frames; frames++) {
        const position = 'action ' + actionIndex + ', frame ' + frames;
        let status: string;
        try {
          status = runtime.tick(action.keys, frames === 1 ? pointer : undefined).status;
        } catch (error) {
          const detail = error instanceof Error ? ' ' + error.message : '';
          throw new Error('Playtest failed at ' + position + '.' + detail);
        }
        if (status === 'playing') continue;
        if (status === playtest.expected) return;
        throw new Error('Playtest expected ' + playtest.expected + ' but reached ' + status + ' at ' + position + '.');
      }
    }
    throw new Error('Playtest expected ' + playtest.expected + ' but was still playing after action ' +
      actionIndex + ', frame ' + (frames - 1) + '.');
  } finally {
    runtime.dispose();
  }
}

const probeKeys: KeyCode[][] = [[], ['ArrowLeft'], ['ArrowRight'], ['ArrowUp'], ['ArrowDown'], ['Space'], []];

try {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of process.stdin) {
    size += part.length;
    if (size > maxInputBytes) throw new Error('The validator input exceeds its size limit.');
    parts.push(part);
  }
  const input: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (typeof input !== 'object' || input === null || !('source' in input) || typeof input.source !== 'string' || !('manifest' in input)) {
    throw new Error('Invalid validator input.');
  }
  const manifest = manifestSchema.parse(input.manifest);
  const playtest = 'playtest' in input ? checkPlaytest(input.playtest, manifest) : undefined;
  const runtime = await createGameRuntime(input.source, manifest);
  try {
    const first = runtime.init(20261207);
    if (first.status === 'playing') {
      const controls = manifest.controls.map(({ key }) => [key]);
      const probes: { keys: KeyCode[]; pointer?: PointerInput | AbsolutePointerInput }[] = [...probeKeys, ...controls].map((keys) => ({ keys }));
      if (manifest.protocolVersion === PROTOCOL_3D_VERSION) {
        probes.unshift({ keys: [], pointer: { dx: 18, dy: -8, primary: true } });
      } else if (manifest.pointer === 'absolute') {
        probes.unshift({ keys: [], pointer: { x: 0, y: 0, primary: true } });
      }
      for (const { keys, pointer } of probes) {
        if (runtime.tick(keys, pointer).status !== 'playing') break;
      }
    }
  } finally {
    runtime.dispose();
  }
  if (playtest) await runPlaytest(input.source, manifest, playtest);
  process.stdout.write(JSON.stringify({ ok: true }));
} catch (error) {
  const message = error instanceof Error ? error.message.slice(0, 280) : 'The game could not be validated.';
  process.stdout.write(JSON.stringify({ error: message }));
}
