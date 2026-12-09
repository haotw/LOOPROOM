import { MAX_GAME_BYTES, MAX_MANIFEST_BYTES, PROTOCOL_3D_VERSION, manifestSchema } from '../shared/protocol.ts';
import type { AbsolutePointerInput, AnyFrame, GameManifest, KeyCode } from '../shared/protocol.ts';
import { checkInteractionTests, checkPlaytest, MAX_INTERACTION_TEST_BYTES, MAX_PLAYTEST_BYTES } from './generation/playtest.ts';
import type { InteractionTest, Playtest } from './generation/playtest.ts';
import { verifyInteractionCheck } from './generation/interaction-checks.ts';
import { createGameRuntime } from '../shared/runtime.ts';
import type { InteractionReplayEvidence, ValidationEvidence, ValidationInput } from './validate-game.ts';

// JSON may escape each source byte as a six-byte unicode sequence.
const maxInputBytes = MAX_GAME_BYTES * 6 + MAX_MANIFEST_BYTES + MAX_PLAYTEST_BYTES + MAX_INTERACTION_TEST_BYTES;

async function runPlaytest(source: string, manifest: GameManifest, playtest: Playtest, capture: boolean) {
  // A fresh guest matches the player's first launch, with no state from the baseline probes.
  const runtime = await createGameRuntime(source, manifest);
  try {
    const initial = runtime.init(playtest.seed);
    if (initial.status !== 'playing') {
      throw new Error('Playtest expected ' + playtest.expected + ' after input but started ' + initial.status + '.');
    }

    let actionIndex = 0;
    let frames = 0;
    let framesExecuted = 0;
    for (const action of playtest.actions) {
      actionIndex++;
      const pointer = action.click ? { ...action.click, primary: true } : action.look;
      for (frames = 1; frames <= action.frames; frames++) {
        const position = 'action ' + actionIndex + ', frame ' + frames;
        let frame: AnyFrame;
        try {
          frame = runtime.tick(action.keys, frames === 1 ? pointer : undefined);
          framesExecuted++;
        } catch (error) {
          const detail = error instanceof Error ? ' ' + error.message : '';
          throw new Error('Playtest failed at ' + position + '.' + detail);
        }
        if (frame.status === 'playing') continue;
        if (frame.status !== playtest.expected) {
          throw new Error('Playtest expected ' + playtest.expected + ' but reached ' + frame.status + ' at ' + position + '.');
        }
        if (!capture) return;
        return {
          initialFrame: initial,
          lastFrame: frame,
          summary: { seed: playtest.seed, expected: playtest.expected, actual: frame.status, actionsExecuted: actionIndex, framesExecuted },
        };
      }
    }
    throw new Error('Playtest expected ' + playtest.expected + ' but was still playing after action ' +
      actionIndex + ', frame ' + (frames - 1) + '.');
  } finally {
    runtime.dispose();
  }
}

async function runInteractionTest(source: string, manifest: GameManifest, test: InteractionTest) {
  const label = 'Interaction test ' + JSON.stringify(test.name);
  const runtime = await createGameRuntime(source, manifest);
  try {
    let before: AnyFrame;
    try {
      before = runtime.init(test.seed);
    } catch (error) {
      const detail = error instanceof Error ? ' ' + error.message : '';
      throw new Error(label + ' failed during initialization with seed ' + test.seed + '.' + detail);
    }
    if (before.status !== 'playing') {
      throw new Error(label + ' started ' + before.status + ' before any input.');
    }

    let after = before;
    let framesExecuted = 0;
    let position = '';
    let cursor: AbsolutePointerInput | undefined;
    for (const [actionIndex, action] of test.actions.entries()) {
      if (action.click) cursor = { ...action.click, primary: false };
      const pointer = action.click ? { ...action.click, primary: true } : action.look ?? cursor;
      const input = 'keys ' + (action.keys.join('+') || '(none)') +
        (action.click ? ', click (' + action.click.x + ', ' + action.click.y + ') on first frame' :
          action.look ? ', look (' + action.look.dx + ', ' + action.look.dy + ', primary ' + action.look.primary + ') on first frame' : '');
      for (let frameIndex = 1; frameIndex <= action.frames; frameIndex++) {
        position = 'action ' + (actionIndex + 1) + ', frame ' + frameIndex + ' (' + input + ')';
        try {
          after = runtime.tick(action.keys, frameIndex === 1 ? pointer : cursor);
          framesExecuted++;
        } catch (error) {
          const detail = error instanceof Error ? ' ' + error.message : '';
          throw new Error(label + ' failed at ' + position + '.' + detail);
        }
        const isLastFrame = actionIndex + 1 === test.actions.length && frameIndex === action.frames;
        if (after.status !== 'playing' && !isLastFrame) {
          throw new Error(label + ' reached ' + after.status + ' at ' + position + ' before completing its inputs.');
        }
      }
    }

    const observations = test.checks.map((check) => {
      try {
        return verifyInteractionCheck(check, before, after, manifest.canvas);
      } catch (error) {
        const detail = error instanceof Error ? ' ' + error.message : '';
        throw new Error(label + ' failed at ' + position + ', check ' + check.type + '.' + detail);
      }
    });
    const summary: InteractionReplayEvidence = {
      name: test.name, seed: test.seed, actions: test.actions, checks: test.checks, observations,
      initialStatus: before.status, finalStatus: after.status, actionsExecuted: test.actions.length, framesExecuted,
    };
    return { before, after, summary };
  } finally {
    runtime.dispose();
  }
}

const probeKeys: KeyCode[][] = [[], ['ArrowLeft'], ['ArrowRight'], ['ArrowUp'], ['ArrowDown'], ['Space'], []];

async function runSmoke(source: string, manifest: GameManifest, capture: boolean) {
  const runtime = await createGameRuntime(source, manifest);
  try {
    const seed = 20261207;
    const initialFrame = runtime.init(seed);
    let lastFrame = initialFrame;
    const inputs: ValidationInput[] = [];
    if (initialFrame.status === 'playing') {
      const controls = manifest.controls.map(({ key }) => [key]);
      const probes: ValidationInput[] = [...probeKeys, ...controls].map((keys) => ({ keys }));
      if (manifest.protocolVersion === PROTOCOL_3D_VERSION) {
        probes.unshift({ keys: [], pointer: { dx: 18, dy: -8, primary: true } });
      } else if (manifest.pointer === 'absolute') {
        probes.unshift({ keys: [], pointer: { x: 0, y: 0, primary: true } });
      }
      for (const probe of probes) {
        lastFrame = runtime.tick(probe.keys, probe.pointer);
        if (capture) inputs.push(probe);
        if (lastFrame.status !== 'playing') break;
      }
    }
    if (!capture) return;
    return { initialFrame, lastFrame, summary: { seed, initialStatus: initialFrame.status, finalStatus: lastFrame.status, inputs } };
  } finally {
    runtime.dispose();
  }
}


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
  const tests = 'interactionTests' in input ? checkInteractionTests(input.interactionTests, manifest) : [];
  const capture = 'captureEvidence' in input && input.captureEvidence === true;
  const smoke = await runSmoke(input.source, manifest, capture);
  const replay = playtest && await runPlaytest(input.source, manifest, playtest, capture);
  const interactionTests: InteractionReplayEvidence[] = [];
  let interactionFrames: ValidationEvidence['interactionFrames'];
  for (const test of tests) {
    const result = await runInteractionTest(input.source, manifest, test);
    if (capture) {
      interactionFrames ??= { before: result.before, after: result.after };
      interactionTests.push(result.summary);
    }
  }

  const frames = replay ?? smoke;
  const evidence: ValidationEvidence | undefined = frames && smoke && {
    initialFrame: frames.initialFrame,
    lastFrame: frames.lastFrame,
    smoke: smoke.summary,
    playtest: replay?.summary,
    ...(interactionFrames ? { interactionFrames, interactionTests } : {}),
  };
  process.stdout.write(JSON.stringify({ ok: true, evidence }));
} catch (error) {
  const message = error instanceof Error ? error.message.slice(0, 1024) : 'The game could not be validated.';
  process.stdout.write(JSON.stringify({ error: message }));
}
