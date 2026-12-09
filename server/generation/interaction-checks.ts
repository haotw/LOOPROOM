import { sceneObjectYaw } from '../../shared/protocol.ts';
import type { AnyFrame, GameManifest, SceneFrame } from '../../shared/protocol.ts';
import { sceneViewProjection } from '../../web/player/draw-scene.ts';
import type { InteractionCheck } from './playtest.ts';

const MIN_CHANGE = 1e-6;
const MIN_SCREEN_CHANGE_PX = 1;
const MIN_FACING_DOT = 0.95;

function objectById(frame: SceneFrame, id: string, phase: 'initial' | 'final') {
  const object = frame.objects.find((entry) => entry.id === id);
  if (!object) throw new Error('Object ' + id + ' is missing from the ' + phase + ' frame.');
  return object;
}

function expectChange(label: string, before: number, after: number, direction: 'increase' | 'decrease') {
  const delta = direction === 'increase' ? after - before : before - after;
  if (delta <= MIN_CHANGE) {
    throw new Error(label + ' expected to ' + direction + ' but changed from ' + before + ' to ' + after + '.');
  }
  return label + ' changed from ' + before + ' to ' + after + '.';
}

function screenX(frame: SceneFrame, id: string, phase: 'initial' | 'final', canvas: GameManifest['canvas']) {
  const { x, y, z } = objectById(frame, id, phase);
  const matrix = sceneViewProjection(frame.camera, canvas.width / canvas.height);
  const clipX = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12];
  const clipY = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13];
  const clipZ = matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14];
  const clipW = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15];
  if (clipW <= 0 || Math.max(Math.abs(clipX), Math.abs(clipY), Math.abs(clipZ)) > clipW) {
    throw new Error('Object ' + id + ' center is outside the viewport in the ' + phase + ' frame.');
  }
  return (1 + clipX / clipW) * canvas.width / 2;
}

function hudText(frame: SceneFrame, field: 'objective' | 'detail', phase: 'initial' | 'final') {
  const value = frame.hud?.[field];
  if (value === undefined) throw new Error('HUD ' + field + ' is missing from the ' + phase + ' frame.');
  return value;
}

function numberAt(text: string, index: number, label: string, phase: 'initial' | 'final') {
  const token = text.match(/[+-]?(?:\d+(?:\.\d+)?|\.\d+)/g)?.[index];
  const value = Number(token);
  if (!Number.isFinite(value)) throw new Error(label + ' is missing a finite number in the ' + phase + ' frame.');
  return value;
}

function canvasText(frame: AnyFrame, expected: string) {
  if (!('draw' in frame)) throw new Error('Expected a canvas frame.');
  return frame.draw.find(command => command.op === 'text' && command.text.includes(expected));
}

function facingDot(frame: SceneFrame, check: Extract<InteractionCheck, {type: 'object-faces'}>) {
  const object = frame.objects.find(entry => entry.id === check.objectId);
  const target = frame.objects.find(entry => entry.id === check.towardId);
  const origin = check.originId ? frame.objects.find(entry => entry.id === check.originId) : object;
  if (!object || !target || !origin) return undefined;
  const x = target.x - origin.x;
  const z = target.z - origin.z;
  const length = Math.hypot(x, z);
  if (length <= MIN_CHANGE) return undefined;
  const yaw = sceneObjectYaw(object);
  return (Math.sin(yaw) * x - Math.cos(yaw) * z) / length;
}

function expectNewMatch(label: string, wasMatched: boolean) {
  if (wasMatched) throw new Error(label + ' already matched before the inputs.');
}

export function verifyInteractionCheck(
  check: InteractionCheck, before: AnyFrame, after: AnyFrame, canvas: GameManifest['canvas'],
): string {
  if (check.type === 'canvas-text-includes') {
    const text = canvasText(after, check.text);
    if (!text || text.op !== 'text') throw new Error('Final canvas text did not include ' + JSON.stringify(check.text) + '.');
    if (check.changes) expectNewMatch('Canvas text', !!canvasText(before, check.text));
    return 'Canvas drew ' + JSON.stringify(text.text) + '.';
  }

  if (!('objects' in before) || !('objects' in after)) throw new Error('Expected scene frames.');
  switch (check.type) {
    case 'object-moves': {
      const start = objectById(before, check.objectId, 'initial')[check.axis];
      const end = objectById(after, check.objectId, 'final')[check.axis];
      return expectChange(check.objectId + '.' + check.axis, start, end, check.direction);
    }
    case 'object-screen-moves': {
      const start = screenX(before, check.objectId, 'initial', canvas);
      const end = screenX(after, check.objectId, 'final', canvas);
      const delta = check.direction === 'right' ? end - start : start - end;
      const positions = start.toFixed(2) + ' px to ' + end.toFixed(2) + ' px';
      if (delta < MIN_SCREEN_CHANGE_PX) {
        throw new Error(check.objectId + ' expected to move ' + check.direction + ' by at least ' + MIN_SCREEN_CHANGE_PX +
          ' px on screen, but changed from ' + positions + '.');
      }
      return check.objectId + ' moved ' + check.direction + ' on screen from ' + positions + '.';
    }
    case 'object-faces': {
      const object = objectById(after, check.objectId, 'final');
      const target = objectById(after, check.towardId, 'final');
      const origin = check.originId ? objectById(after, check.originId, 'final') : object;
      const dot = facingDot(after, check);
      if (dot === undefined) {
        throw new Error('Object ' + origin.id + ' overlaps ' + target.id + ' in the X/Z plane.');
      }
      const description = object.id + ' facing ' + target.id + ' from ' + origin.id + ' (dot ' + dot.toFixed(3) + ')';
      if (dot < MIN_FACING_DOT) throw new Error('Expected ' + description + ' to reach at least ' + MIN_FACING_DOT + '.');
      if (check.changes) expectNewMatch('Facing condition', (facingDot(before, check) ?? -1) >= MIN_FACING_DOT);
      return description + '.';
    }
    case 'distance-changes': {
      const distance = (frame: SceneFrame, phase: 'initial' | 'final') => {
        const first = objectById(frame, check.firstId, phase);
        const second = objectById(frame, check.secondId, phase);
        return Math.hypot(first.x - second.x, first.y - second.y, first.z - second.z);
      };
      return expectChange('Distance between ' + check.firstId + ' and ' + check.secondId,
        distance(before, 'initial'), distance(after, 'final'), check.direction);
    }
    case 'label-equals': {
      const text = objectById(after, check.objectId, 'final').label?.text;
      if (text !== check.text) {
        throw new Error(check.objectId + ' label was ' + (text === undefined ? 'absent' : JSON.stringify(text)) +
          ', expected ' + JSON.stringify(check.text) + '.');
      }
      if (check.changes) {
        const previous = before.objects.find(entry => entry.id === check.objectId);
        expectNewMatch(check.objectId + ' label', previous?.label?.text === check.text);
      }
      return check.objectId + ' label reads ' + JSON.stringify(text) + '.';
    }
    case 'hud-includes': {
      const text = hudText(after, check.field, 'final');
      if (!text.includes(check.text)) {
        throw new Error('HUD ' + check.field + ' was ' + JSON.stringify(text) + ', expected it to include ' + JSON.stringify(check.text) + '.');
      }
      if (check.changes) expectNewMatch('HUD ' + check.field, before.hud?.[check.field]?.includes(check.text) ?? false);
      return 'HUD ' + check.field + ' reads ' + JSON.stringify(text) + '.';
    }
    case 'hud-number-changes': {
      const index = check.index ?? 0;
      const label = 'HUD ' + check.field + ' number at index ' + index;
      const start = numberAt(hudText(before, check.field, 'initial'), index, label, 'initial');
      const end = numberAt(hudText(after, check.field, 'final'), index, label, 'final');
      return expectChange(label, start, end, check.direction);
    }
  }
}
