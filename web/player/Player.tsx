import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { FIXED_STEP_MS, MAX_POINTER_DELTA, isKeyCode, parseFrame, parseSceneFrame } from '../../shared/protocol.ts';
import type { AbsolutePointerInput, KeyCode, PointerInput, SceneFrame } from '../../shared/protocol.ts';
import { drawFrame } from './draw-frame.ts';
import { createSceneRenderer } from './draw-scene.ts';
import type { PlayerReply, PlayerRequest } from './game-worker.ts';
import { loadGame } from './load-game.ts';
import { createPlayReporter } from './play-events.ts';
import type { PlayEventDetails } from '../../shared/play-events.ts';
import './player.css';

export type PlayerStatus = 'loading' | 'initializing' | 'ready' | 'error';

export interface PlayerProps {
  manifestUrl: string;
  manifestSha256: string;
  versionId?: string;
  preview?: boolean;
  reportPlay?: boolean;
  onStatusChange?: (status: PlayerStatus) => void;
}

const LOAD_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 6_000;
const FRAME_TIMEOUT_MS = 1_500;
const MAX_QUEUED_CLICKS = 8;

function limitPointerDelta(delta: number) {
  return Math.max(-MAX_POINTER_DELTA, Math.min(MAX_POINTER_DELTA, delta));
}

export function Player({ manifestUrl, manifestSha256, versionId, preview = false, reportPlay = true, onStatusChange }: PlayerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLElement>(null);
  const report = useRef(onStatusChange);
  const keys = useRef(new Set<KeyCode>());
  const taps = useRef(new Set<KeyCode>());
  const requestCapture = useRef<(() => void) | null>(null);
  const controlsId = useId();
  const restarting = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<PlayerStatus>('loading');
  const [outcome, setOutcome] = useState<'won' | 'lost' | null>(null);
  const [progress, setProgress] = useState<{ completed: number; total: number }>();
  const [problem, setProblem] = useState('');
  const [isScene, setIsScene] = useState(false);
  const [hasCanvasPointer, setHasCanvasPointer] = useState(false);
  const [hud, setHud] = useState<SceneFrame['hud']>();
  const [capture, setCapture] = useState<'idle' | 'locked' | 'unavailable'>('idle');

  useEffect(() => { report.current = onStatusChange; }, [onStatusChange]);

  useEffect(() => {
    const target = canvasRef.current;
    if (!target) return;
    const canvas = target;
    const pressed = keys.current;
    const recent = taps.current;
    const controller = new AbortController();
    const pointer: PointerInput = { dx: 0, dy: 0, primary: false };
    const canvasClicks: AbsolutePointerInput[] = [];
    let canvasPointer: AbsolutePointerInput | undefined;
    let acceptsCanvasPointer = false;
    let active = true;
    let worker: Worker | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let animation: number | undefined;
    let images: Map<string, ImageBitmap> | undefined;
    let disposeScene: (() => void) | undefined;
    let pending: PlayerRequest['type'] | undefined;
    let nextTick = 0;
    let readyAt: number | undefined;
    let scene = false;
    let capturePending = false;
    const startedAt = performance.now();
    const record = reportPlay ? createPlayReporter(versionId, preview ? 'preview' : 'play') : () => {};
    restarting.current = false;

    function clearPointer() {
      pointer.dx = 0;
      pointer.dy = 0;
      pointer.primary = false;
    }

    function releaseControls() {
      pressed.clear();
      recent.clear();
      clearPointer();
      canvasClicks.length = 0;
      canvasPointer = undefined;
      if (document.pointerLockElement === canvas) document.exitPointerLock();
    }

    function captureChanged() {
      if (!scene) return;
      const locked = document.pointerLockElement === canvas;
      capturePending = false;
      clearPointer();
      if (!active || document.hidden) {
        if (locked) document.exitPointerLock();
        return;
      }
      setCapture(locked ? 'locked' : 'idle');
    }

    function captureFailed() {
      if (!capturePending) return;
      capturePending = false;
      if (active) setCapture('unavailable');
    }

    function capturePointer() {
      if (!active || !scene || readyAt === undefined || capturePending || document.pointerLockElement === canvas) return;
      canvas.focus({ preventScroll: true });
      capturePending = true;
      try {
        if (!canvas.requestPointerLock) {
          captureFailed();
          return;
        }
        const request = canvas.requestPointerLock();
        void request?.then(() => {
          if ((!active || document.hidden) && document.pointerLockElement === canvas) document.exitPointerLock();
        }, captureFailed);
      } catch {
        captureFailed();
      }
    }

    function movePointer(event: MouseEvent) {
      if (!active || document.pointerLockElement !== canvas) return;
      pointer.dx += event.movementX;
      pointer.dy += event.movementY;
    }

    function pressPointer(event: MouseEvent) {
      if (active && document.pointerLockElement === canvas && event.button === 0) pointer.primary = true;
    }

    function canvasPosition(event: MouseEvent) {
      if (!active || readyAt === undefined || !acceptsCanvasPointer) return;
      const bounds = canvas.getBoundingClientRect();
      // object-fit: contain can center letterboxed pixels inside the canvas element.
      const scale = Math.min(bounds.width / canvas.width, bounds.height / canvas.height);
      if (scale <= 0) return;
      const left = bounds.left + (bounds.width - canvas.width * scale) / 2;
      const top = bounds.top + (bounds.height - canvas.height * scale) / 2;
      const x = (event.clientX - left) / scale;
      const y = (event.clientY - top) / scale;
      if (x >= 0 && x <= canvas.width && y >= 0 && y <= canvas.height) return { x, y };
    }

    function moveCanvasPointer(event: PointerEvent) {
      if (!event.isPrimary) return;
      const position = canvasPosition(event);
      if (position) canvasPointer = { ...position, primary: false };
    }

    function clickCanvas(event: MouseEvent) {
      if (scene) {
        capturePointer();
        return;
      }
      if (event.button !== 0) return;
      const position = canvasPosition(event);
      if (!position) return;
      canvas.focus({ preventScroll: true });
      canvasPointer = { ...position, primary: false };
      if (canvasClicks.length < MAX_QUEUED_CLICKS) canvasClicks.push({ ...position, primary: true });
    }

    function contextLost() {
      fail('3D 画面已中断，请重试。', 'webgl-context');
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
      disposeScene?.();
      images?.forEach((image) => image.close());
      releaseControls();
    }

    function fail(message: string, reason: NonNullable<PlayEventDetails['reason']>) {
      if (!active) return;
      const durationMs = Math.round(performance.now() - (readyAt ?? startedAt));
      if (readyAt === undefined) record('load_failed', { reason, durationMs });
      else record('play_ended', { result: 'error', reason, durationMs });
      cleanupRuntime();
      setProblem(message);
      updateStatus('error');
    }

    function leave(result: 'left' | 'restarted') {
      if (!active) return;
      const durationMs = Math.round(performance.now() - (readyAt ?? startedAt));
      if (readyAt === undefined) record('load_cancelled', { durationMs });
      else record('play_ended', { result, durationMs });
      cleanupRuntime();
    }

    function pageHidden(event: PageTransitionEvent) {
      if (!event.persisted) leave('left');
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
        const tick: PlayerRequest = { type: 'tick', keys: [...input] };
        if (scene) {
          tick.pointer = { dx: limitPointerDelta(pointer.dx), dy: limitPointerDelta(pointer.dy), primary: pointer.primary };
          clearPointer();
        } else if (acceptsCanvasPointer) {
          tick.pointer = canvasClicks.shift() ?? canvasPointer;
        }
        send(tick);
      }
      animation = requestAnimationFrame(schedule);
    }

    async function start() {
      let downloaded = false;
      watchdog = setTimeout(() => fail('读取游戏文件超时。', 'download-timeout'), LOAD_TIMEOUT_MS);
      try {
        const game = await loadGame(manifestUrl, manifestSha256, versionId, controller.signal, (completed, total) => {
          if (active) setProgress({ completed, total });
        });
        if (!active) {
          game.images.forEach((image) => image.close());
          return;
        }
        clearTimeout(watchdog);
        images = game.images;
        downloaded = true;
        canvas.width = game.manifest.canvas.width;
        canvas.height = game.manifest.canvas.height;
        const assetIds = new Set(game.images.keys());
        let renderFrame: (value: unknown) => SceneFrame['status'];
        if (game.manifest.protocolVersion === 2) {
          scene = true;
          setIsScene(true);
          const maxObjects = game.manifest.scene.maxObjects;
          try {
            const renderer = createSceneRenderer(canvas, game.images);
            disposeScene = renderer.dispose;
            let previousHud: SceneFrame['hud'];
            renderFrame = (value) => {
              const frame = parseSceneFrame(value, assetIds, maxObjects);
              renderer.draw(frame);
              const next = frame.hud;
              if (previousHud?.objective !== next?.objective || previousHud?.detail !== next?.detail ||
                previousHud?.crosshair !== next?.crosshair || previousHud?.flash !== next?.flash) {
                previousHud = next;
                setHud(next);
              }
              return frame.status;
            };
          } catch {
            fail('无法启动 3D 画面。请确认浏览器支持 WebGL。', 'webgl');
            return;
          }
        } else {
          acceptsCanvasPointer = game.manifest.pointer === 'absolute';
          setHasCanvasPointer(acceptsCanvasPointer);
          const context = canvas.getContext('2d');
          if (!context) throw new Error('Canvas is unavailable.');
          renderFrame = (value) => {
            const frame = parseFrame(value, assetIds);
            drawFrame(context, frame, game.images);
            return frame.status;
          };
        }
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
            const result = renderFrame(data.frame);
            if (initializing) {
              readyAt = performance.now();
              updateStatus('ready');
              record('load_ready', { durationMs: Math.round(readyAt - startedAt) });
            }
            if (result !== 'playing') {
              setOutcome(result);
              record('play_ended', { result, durationMs: Math.round(performance.now() - (readyAt ?? startedAt)) });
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
        if (downloaded) fail('无法初始化游戏。', 'initialization');
        else fail('无法加载游戏文件。', 'download');
      }
    }

    updateStatus('loading');
    setProblem('');
    setProgress(undefined);
    setOutcome(null);
    setIsScene(false);
    setHasCanvasPointer(false);
    setHud(undefined);
    setCapture('idle');
    requestCapture.current = capturePointer;
    record('load_started');
    canvas.addEventListener('blur', releaseControls);
    canvas.addEventListener('click', clickCanvas);
    canvas.addEventListener('pointermove', moveCanvasPointer);
    canvas.addEventListener('webglcontextlost', contextLost);
    window.addEventListener('blur', releaseControls);
    window.addEventListener('pagehide', pageHidden);
    document.addEventListener('visibilitychange', releaseControls);
    document.addEventListener('pointerlockchange', captureChanged);
    document.addEventListener('pointerlockerror', captureFailed);
    document.addEventListener('mousemove', movePointer);
    document.addEventListener('mousedown', pressPointer);
    void start();
    return () => {
      requestCapture.current = null;
      canvas.removeEventListener('blur', releaseControls);
      canvas.removeEventListener('click', clickCanvas);
      canvas.removeEventListener('pointermove', moveCanvasPointer);
      canvas.removeEventListener('webglcontextlost', contextLost);
      window.removeEventListener('blur', releaseControls);
      window.removeEventListener('pagehide', pageHidden);
      document.removeEventListener('visibilitychange', releaseControls);
      document.removeEventListener('pointerlockchange', captureChanged);
      document.removeEventListener('pointerlockerror', captureFailed);
      document.removeEventListener('mousemove', movePointer);
      document.removeEventListener('mousedown', pressPointer);
      leave(restarting.current ? 'restarted' : 'left');
    };
  }, [manifestUrl, manifestSha256, versionId, preview, reportPlay, attempt]);

  useEffect(() => {
    const focused = document.activeElement;
    if (status === 'ready' && !outcome && (focused === document.body || focused?.matches('main') || stageRef.current?.contains(focused))) {
      canvasRef.current?.focus({ preventScroll: true });
    }
  }, [status, outcome]);

  function updateKey(event: KeyboardEvent<HTMLCanvasElement>, pressed: boolean) {
    if (status !== 'ready' || outcome || !isKeyCode(event.code)) return;
    if (!pressed) keys.current.delete(event.code);
    if (event.code === 'Escape' && document.pointerLockElement === event.currentTarget) {
      if (pressed) document.exitPointerLock();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    if (pressed) {
      keys.current.add(event.code);
      if (!event.repeat) taps.current.add(event.code);
    }
  }

  function restart() {
    restarting.current = true;
    setAttempt((previous) => previous + 1);
  }

  const playing = status === 'ready' && !outcome;
  const controls = isScene
    ? capture === 'locked' ? '移动鼠标环视，单击操作。按 Esc 释放鼠标。'
      : capture === 'unavailable' ? '无法捕获鼠标。仍可使用游戏提供的键盘操作。'
        : '点击画面或选择“捕获鼠标”开始环视。按 Esc 释放鼠标。'
    : hasCanvasPointer ? '可点击画面，或按 Tab 聚焦后使用键盘。'
      : '点击画面或按 Tab 聚焦，以使用键盘。';

  return (
    <section ref={stageRef} className={isScene ? 'game-player game-player-3d' : 'game-player'} aria-label="游戏播放器">
      <div className="game-stage" aria-busy={status === 'loading' || status === 'initializing'}>
        <canvas key={JSON.stringify([manifestUrl, manifestSha256, versionId, attempt])} ref={canvasRef} width={960} height={540}
          aria-label={isScene ? '3D 游戏画面' : '游戏画面'} aria-describedby={playing ? controlsId : undefined}
          tabIndex={playing ? 0 : -1}
          className={status === 'ready' ? 'game-canvas' : 'game-canvas game-canvas-hidden'}
          onKeyDown={(event) => updateKey(event, true)} onKeyUp={(event) => updateKey(event, false)} />
        {playing && hud && (
          <div className="game-scene-overlay">
            <div className="game-scene-hud">
              <p>{hud.objective}</p>
              {hud.detail && <p>{hud.detail}</p>}
            </div>
            {hud.crosshair && <span className="game-scene-crosshair" aria-hidden="true" />}
            {hud.flash && <span className="game-scene-flash" aria-hidden="true" />}
          </div>
        )}
        {(status === 'loading' || status === 'initializing') && (
          <div className="game-stage-message" role="status">
            <span className="game-spinner" aria-hidden="true" />
            <p>{status === 'initializing' ? '正在初始化…' : progress
              ? `正在读取游戏（${progress.completed}/${progress.total}）…` : '正在读取游戏…'}</p>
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
      {playing && (
        <div className="game-player-controls">
          <p id={controlsId} role={isScene ? 'status' : undefined}>{controls}</p>
          <div className="game-player-actions">
            {isScene && capture !== 'locked' && <button type="button" className="game-action" onClick={() => requestCapture.current?.()}>捕获鼠标</button>}
            <button type="button" className="game-action" onClick={restart}>重新开始</button>
          </div>
        </div>
      )}
    </section>
  );
}
