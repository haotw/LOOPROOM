import { MAX_GAME_BYTES, MAX_MANIFEST_BYTES, PROTOCOL_3D_VERSION, manifestSchema } from '../shared/protocol.ts';
import type { KeyCode, PointerInput } from '../shared/protocol.ts';
import { createGameRuntime } from '../shared/runtime.ts';

// JSON may escape each source byte as a six-byte unicode sequence.
const maxInputBytes = MAX_GAME_BYTES * 6 + MAX_MANIFEST_BYTES;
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
  const runtime = await createGameRuntime(input.source, manifest);
  try {
    const first = runtime.init(20261207);
    if (first.status === 'playing') {
      const controls = manifest.controls.map(({ key }) => [key]);
      const probes: { keys: KeyCode[]; pointer?: PointerInput }[] = [...probeKeys, ...controls].map((keys) => ({ keys }));
      if (manifest.protocolVersion === PROTOCOL_3D_VERSION) {
        probes.unshift({ keys: [], pointer: { dx: 18, dy: -8, primary: true } });
      }
      for (const { keys, pointer } of probes) {
        if (runtime.tick(keys, pointer).status !== 'playing') break;
      }
    }
  } finally {
    runtime.dispose();
  }
  process.stdout.write(JSON.stringify({ ok: true }));
} catch (error) {
  const message = error instanceof Error ? error.message.slice(0, 280) : 'The game could not be validated.';
  process.stdout.write(JSON.stringify({ error: message }));
}
