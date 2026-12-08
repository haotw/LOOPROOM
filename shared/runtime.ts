import releaseSync from '@jitl/quickjs-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import type { QuickJSHandle, QuickJSWASMModule } from 'quickjs-emscripten-core';
import { FIXED_STEP_SECONDS, MAX_GAME_BYTES, MAX_POINTER_DELTA, PROTOCOL_3D_VERSION, parseFrame, parseSceneFrame } from './protocol.ts';
import type { AbsolutePointerInput, AnyFrame, CanvasManifest, Frame, GameManifest, KeyCode, PointerInput, SceneFrame, SceneManifest } from './protocol.ts';

const GUEST_HEAP_BYTES = 16 * 1024 * 1024;
const GUEST_STACK_BYTES = 384 * 1024;
const INIT_DEADLINE_MS = 200;
const TICK_DEADLINE_MS = 40;
const MAX_FRAME_CHARS = 64 * 1024;
let enginePromise: Promise<QuickJSWASMModule> | undefined;

export interface GameRuntime<Output extends AnyFrame = Frame> {
  init(seed: number): Output;
  tick(keys: KeyCode[], pointer?: PointerInput | AbsolutePointerInput): Output;
  dispose(): void;
}

function pointerDelta(value = 0): number {
  return Number.isFinite(value) ? Math.max(-MAX_POINTER_DELTA, Math.min(MAX_POINTER_DELTA, value)) : 0;
}

function absolutePointer(pointer: AbsolutePointerInput | undefined, { width, height }: GameManifest['canvas']): AbsolutePointerInput {
  if (!pointer || !Number.isFinite(pointer.x) || !Number.isFinite(pointer.y)) return { x: 0, y: 0, primary: false };
  return {
    x: Math.max(0, Math.min(width, pointer.x)),
    y: Math.max(0, Math.min(height, pointer.y)),
    primary: pointer.primary === true,
  };
}

export function createGameRuntime(source: string, manifest: CanvasManifest): Promise<GameRuntime<Frame>>;
export function createGameRuntime(source: string, manifest: SceneManifest): Promise<GameRuntime<SceneFrame>>;
export function createGameRuntime(source: string, manifest: GameManifest): Promise<GameRuntime<AnyFrame>>;
export async function createGameRuntime(source: string, manifest: GameManifest): Promise<GameRuntime<AnyFrame>> {
  if (source.length > MAX_GAME_BYTES || new TextEncoder().encode(source).length > MAX_GAME_BYTES) {
    throw new Error('The game source exceeds its size limit.');
  }

  const engine = await (enginePromise ??= newQuickJSWASMModuleFromVariant(releaseSync));
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(GUEST_HEAP_BYTES);
  runtime.setMaxStackSize(GUEST_STACK_BYTES);
  let deadline = 0;
  let interrupted = false;
  runtime.setInterruptHandler(() => {
    if (performance.now() < deadline) return false;
    interrupted = true;
    return true;
  });
  const context = runtime.newContext();
  const kept: QuickJSHandle[] = [];
  let disposed = false;

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const handle of kept.reverse()) handle.dispose();
    context.dispose();
    runtime.dispose();
  }

  function begin(limit: number) {
    if (disposed) throw new Error('The game has already stopped.');
    deadline = performance.now() + limit;
    interrupted = false;
  }

  // Keep the intrinsics in a closure unavailable to the guest. The result is
  // quoted before copying it out of QuickJS to preserve every string character.
  let readError: QuickJSHandle;
  function unwrap(result: ReturnType<typeof context.evalCode>, operation: string): QuickJSHandle {
    if (result.error === undefined) {
      if (performance.now() <= deadline) return result.value;
      result.value.dispose();
      throw new Error(`${operation} exceeded its time limit.`);
    }
    try {
      if (interrupted || performance.now() > deadline) throw new Error(`${operation} exceeded its time limit.`);
      if (readError) {
        begin(20);
        const diagnostic = context.callFunction(readError, context.undefined, result.error);
        if (diagnostic.error) diagnostic.error.dispose();
        else {
          try {
            const message: unknown = JSON.parse(context.getString(diagnostic.value));
            if (typeof message === 'string' && message) throw new Error(`${operation} failed (${message}).`);
          } finally {
            diagnostic.value.dispose();
          }
        }
      }
      throw new Error(`${operation} failed.`);
    } finally {
      result.error.dispose();
    }
  }

  function evaluate(script: string, operation: string, keep = true): QuickJSHandle {
    begin(INIT_DEADLINE_MS);
    const handle = unwrap(context.evalCode(script, 'game.js', { type: 'global', strict: true }), operation);
    if (keep) kept.push(handle);
    return handle;
  }

  try {
    const callGuest = evaluate(`(() => {
      const parse = JSON.parse;
      const quote = JSON.stringify;
      const TypeErrorConstructor = TypeError;
      return (run, input) => {
        const frame = run(parse(input));
        if (typeof frame !== 'string') throw new TypeErrorConstructor('Return a JSON string from init and tick');
        if (frame.length > ${MAX_FRAME_CHARS}) throw new TypeErrorConstructor('The frame exceeds its size limit');
        return quote(frame);
      };
    })()`, 'Runtime setup');
    readError = evaluate(`(() => {
      const quote = JSON.stringify;
      const slice = Function.call.bind(String.prototype.slice);
      return (error) => {
        const message = typeof error === 'string' ? error : error?.message;
        return quote(typeof message === 'string' ? slice(message, 0, 220) : '');
      };
    })()`, 'Runtime setup');
    evaluate(source, 'Loading the game script', false).dispose();

    const init = evaluate("typeof init === 'function' ? init : undefined", 'Finding init');
    const tick = evaluate("typeof tick === 'function' ? tick : undefined", 'Finding tick');
    if (context.typeof(init) !== 'function' || context.typeof(tick) !== 'function') {
      throw new Error('The game script must declare init(options) and tick(input).');
    }

    const assetIds = new Set(manifest.assets.map(({ id }) => id));
    function frame(fn: QuickJSHandle, input: string, operation: string, limit: number): AnyFrame {
      begin(limit);
      const argument = context.newString(input);
      let value: QuickJSHandle;
      try {
        value = unwrap(context.callFunction(callGuest, context.undefined, fn, argument), operation);
      } finally {
        argument.dispose();
      }
      try {
        let parsed: unknown;
        try {
          parsed = JSON.parse(JSON.parse(context.getString(value)));
        } catch {
          throw new Error(`${operation} returned invalid frame JSON.`);
        }
        return manifest.protocolVersion === PROTOCOL_3D_VERSION
          ? parseSceneFrame(parsed, assetIds, manifest.scene.maxObjects)
          : parseFrame(parsed, assetIds);
      } finally {
        value.dispose();
      }
    }

    return {
      init: (seed) => frame(init, JSON.stringify({ seed, ...manifest.canvas }), 'Game initialization', INIT_DEADLINE_MS),
      tick: (keys, pointer) => {
        const input: { dt: number; keys: KeyCode[]; pointer?: AbsolutePointerInput | PointerInput } = { dt: FIXED_STEP_SECONDS, keys };
        if (manifest.protocolVersion === PROTOCOL_3D_VERSION) {
          const relative = pointer && 'dx' in pointer ? pointer : undefined;
          input.pointer = {
            dx: pointerDelta(relative?.dx), dy: pointerDelta(relative?.dy), primary: relative?.primary === true,
          };
        } else if (manifest.pointer === 'absolute') {
          input.pointer = absolutePointer(pointer && 'x' in pointer ? pointer : undefined, manifest.canvas);
        }
        return frame(tick, JSON.stringify(input), 'Game tick', TICK_DEADLINE_MS);
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
