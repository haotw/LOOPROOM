import type { AbsolutePointerInput, AnyFrame, GameManifest, KeyCode, PointerInput } from '../../shared/protocol.ts';
import { createGameRuntime } from '../../shared/runtime.ts';
import type { GameRuntime } from '../../shared/runtime.ts';

export type PlayerRequest =
  | { type: 'start'; source: string; manifest: GameManifest; seed: number }
  | { type: 'tick'; keys: KeyCode[]; pointer?: PointerInput | AbsolutePointerInput };

export type PlayerReply =
  | { type: 'frame'; frame: AnyFrame }
  | { type: 'error'; reason: 'timeout' | 'runtime' };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<PlayerRequest>) => void) | null;
  postMessage(reply: PlayerReply): void;
};
let game: GameRuntime<AnyFrame> | undefined;

scope.onmessage = async ({ data }) => {
  try {
    if (data.type === 'start') {
      game = await createGameRuntime(data.source, data.manifest);
      scope.postMessage({ type: 'frame', frame: game.init(data.seed) });
    } else if (game) {
      scope.postMessage({ type: 'frame', frame: game.tick(data.keys, data.pointer) });
    }
  } catch (error) {
    scope.postMessage({ type: 'error', reason: error instanceof Error && /exceeded its time limit/.test(error.message) ? 'timeout' : 'runtime' });
    game?.dispose();
    game = undefined;
  }
};
