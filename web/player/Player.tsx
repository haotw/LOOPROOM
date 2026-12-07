import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { FIXED_STEP_MS, isKeyCode, parseFrame } from '../../shared/protocol.ts';
import type { KeyCode } from '../../shared/protocol.ts';
import { drawFrame } from './draw-frame.ts';
import type { PlayerReply, PlayerRequest } from './game-worker.ts';
import { loadGame } from './load-game.ts';
import './player.css';

export type PlayerStatus = 'loading' | 'initializing' | 'ready' | 'error';

export interface PlayerProps {
  manifestUrl: string;
  manifestSha256: string;
  versionId?: string;
  onStatusChange?: (status: PlayerStatus) => void;
}

const LOAD_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 6_000;
const FRAME_TIMEOUT_MS = 1_500;

export function Player({ manifestUrl, manifestSha256, versionId, onStatusChange }: PlayerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLElement>(null);
  const report = useRef(onStatusChange);
  const keys = useRef(new Set<KeyCode>());
  const taps = useRef(new Set<KeyCode>());
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<PlayerStatus>('loading');
  const [outcome, setOutcome] = useState<'won' | 'lost' | null>(null);
  const [problem, setProblem] = useState('');

  useEffect(() => { report.current = onStatusChange; }, [onStatusChange]);

  useEffect(() => {
    const target = canvasRef.current;
    if (!target) return;
    const canvas = target;
    const pressed = keys.current;
    const recent = taps.current;
    function clearKeys() {
      pressed.clear();
      recent.clear();
    }
    const controller = new AbortController();
    let active = true;
    let worker: Worker | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let animation: number | undefined;
    let images: Map<string, ImageBitmap> | undefined;
    let pending: PlayerRequest['type'] | undefined;
    let nextTick = 0;
    let ready = false;
    let loadedVersionId = versionId;
    const startedAt = performance.now();

    function record(event: string, details: Record<string, string | number> = {}) {
      console.info(`[game] ${event}`, { versionId: loadedVersionId, ...details });
    }

    function updateStatus(next: PlayerStatus) {
      setStatus(next);
      report.current?.(next);
    }

    function cleanupRuntime() {
      if (!active) return;
      active = false;
      controller.abort();
      clearTimeout(watchdog);
      if (animation !== undefined) cancelAnimationFrame(animation);
      worker?.terminate();
      images?.forEach((image) => image.close());
      clearKeys();
    }

    function fail(message: string, reason: string) {
      if (!active) return;
      cleanupRuntime();
      setProblem(message);
      updateStatus('error');
      record(ready ? 'play_ended' : 'load_failed', { reason, elapsedMs: Math.round(performance.now() - startedAt) });
    }

    function send(message: PlayerRequest) {
      pending = message.type;
      const limit = pending === 'start' ? START_TIMEOUT_MS : FRAME_TIMEOUT_MS;
      watchdog = setTimeout(() => fail('游戏响应超时。', 'timeout'), limit);
      worker?.postMessage(message);
    }

    function schedule(now: number) {
      if (!active) return;
      if (!pending && now >= nextTick - 0.5) {
        nextTick = Math.max(nextTick + FIXED_STEP_MS, now);
        const input = new Set([...pressed, ...recent]);
        recent.clear();
        send({ type: 'tick', keys: [...input] });
      }
      animation = requestAnimationFrame(schedule);
    }

    async function start() {
      watchdog = setTimeout(() => fail('读取游戏文件超时。', 'download-timeout'), LOAD_TIMEOUT_MS);
      try {
        const game = await loadGame(manifestUrl, manifestSha256, versionId, controller.signal);
        if (!active) {
          game.images.forEach((image) => image.close());
          return;
        }
        clearTimeout(watchdog);
        images = game.images;
        loadedVersionId = game.manifest.versionId;
        canvas.width = game.manifest.canvas.width;
        canvas.height = game.manifest.canvas.height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas is unavailable.');
        const assetIds = new Set(game.images.keys());
        updateStatus('initializing');
        worker = new Worker(new URL('./game-worker.ts', import.meta.url), { type: 'module' });
        worker.onerror = () => fail('游戏意外停止。', 'worker');
        worker.onmessageerror = () => fail('无法读取游戏画面。', 'frame');
        worker.onmessage = ({ data }: MessageEvent<PlayerReply>) => {
          if (!active || !pending) return;
          const initializing = pending === 'start';
          pending = undefined;
          clearTimeout(watchdog);
          if (data.type === 'error') {
            fail(data.reason === 'timeout' ? '游戏响应超时。' : '游戏运行出错。', data.reason);
            return;
          }
          try {
            const frame = parseFrame(data.frame, assetIds);
            drawFrame(context, frame, game.images);
            if (initializing) {
              ready = true;
              updateStatus('ready');
              record('load_ready', { elapsedMs: Math.round(performance.now() - startedAt) });
            }
            if (frame.status !== 'playing') {
              setOutcome(frame.status);
              record('play_ended', { result: frame.status });
              cleanupRuntime();
              return;
            }
            if (initializing) {
              nextTick = performance.now();
              animation = requestAnimationFrame(schedule);
            }
          } catch {
            fail('游戏画面数据无效。', 'frame');
          }
        };
        send({ type: 'start', source: game.source, manifest: game.manifest, seed: crypto.getRandomValues(new Uint32Array(1))[0] });
      } catch {
        fail('无法加载游戏文件。', 'download');
      }
    }

    updateStatus('loading');
    setProblem('');
    setOutcome(null);
    record('load_started');
    window.addEventListener('blur', clearKeys);
    document.addEventListener('visibilitychange', clearKeys);
    void start();
    return () => {
      window.removeEventListener('blur', clearKeys);
      document.removeEventListener('visibilitychange', clearKeys);
      cleanupRuntime();
    };
  }, [manifestUrl, manifestSha256, versionId, attempt]);

  useEffect(() => {
    const focused = document.activeElement;
    if (status === 'ready' && !outcome && (focused === document.body || focused?.matches('main') || stageRef.current?.contains(focused))) {
      canvasRef.current?.focus({ preventScroll: true });
    }
  }, [status, outcome]);

  function updateKey(event: KeyboardEvent<HTMLCanvasElement>, pressed: boolean) {
    if (status !== 'ready' || outcome || !isKeyCode(event.code)) return;
    if (!pressed) keys.current.delete(event.code);
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    if (pressed) {
      keys.current.add(event.code);
      if (!event.repeat) taps.current.add(event.code);
    }
  }

  function restart() {
    setAttempt((previous) => previous + 1);
  }

  return (
    <section ref={stageRef} className="game-player" aria-label="游戏播放器">
      <div className="game-stage" aria-busy={status === 'loading' || status === 'initializing'}>
        <canvas ref={canvasRef} width={960} height={540} aria-label="游戏画面，使用键盘游玩" tabIndex={status === 'ready' && !outcome ? 0 : -1}
          className={status === 'ready' ? 'game-canvas' : 'game-canvas game-canvas-hidden'}
          onBlur={() => { keys.current.clear(); taps.current.clear(); }}
          onKeyDown={(event) => updateKey(event, true)} onKeyUp={(event) => updateKey(event, false)} />
        {(status === 'loading' || status === 'initializing') && (
          <div className="game-stage-message" role="status">
            <span className="game-spinner" aria-hidden="true" />
            <p>{status === 'loading' ? '正在读取游戏…' : '正在初始化…'}</p>
          </div>
        )}
        {status === 'error' && (
          <div className="game-stage-message">
            <p role="alert">{problem}</p>
            <button type="button" className="game-action" onClick={restart}>重试</button>
          </div>
        )}
        {status === 'ready' && outcome && (
          <div className="game-stage-message game-stage-outcome">
            <p role="status">{outcome === 'won' ? '游戏胜利' : '游戏失败'}</p>
            <button type="button" className="game-action" onClick={restart}>再玩一次</button>
          </div>
        )}
      </div>
      {status === 'ready' && !outcome && (
        <div className="game-player-controls">
          <p>点击画面或按 Tab 聚焦，以使用键盘。</p>
          <button type="button" className="game-action" onClick={restart}>重新开始</button>
        </div>
      )}
    </section>
  );
}
