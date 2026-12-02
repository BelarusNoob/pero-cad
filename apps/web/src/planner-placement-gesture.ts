import type { PlacementEditor, PlacementHint, PlacementTarget } from './planner-placement-editor-types';
import type { WallPoint } from './planner-wall-editor-types';

type ScreenPoint = Pick<PointerEvent, 'clientX' | 'clientY'>;
export type PlacementPointer = Pick<PointerEvent, 'clientX' | 'clientY' | 'pointerId' | 'pointerType' | 'isPrimary' | 'button' | 'buttons'>
  & Partial<Pick<PointerEvent, 'shiftKey' | 'ctrlKey' | 'metaKey'>>;
type FloorSample = { point: WallPoint; toleranceMm: number };

interface PlacementEvents {
  editor(): PlacementEditor | undefined;
  targetAt(position: ScreenPoint, floor: FloorSample | undefined, editor: PlacementEditor): PlacementTarget | undefined;
  floorAt(position: ScreenPoint): FloorSample | undefined;
  show(hint: PlacementHint | undefined): void;
}

type Press = {
  pointer: PlacementPointer;
  target: PlacementTarget;
  floor?: FloorSample;
  moved: boolean;
};

const moved = (start: ScreenPoint, current: ScreenPoint) =>
  Math.hypot(current.clientX - start.clientX, current.clientY - start.clientY) > 8;

export function createPlacementGesture(events: PlacementEvents) {
  let pressed: Press | undefined;
  let showing = false;
  const touches = new Set<number>();
  const cancelledPointers = new Set<number>();
  let pinching = false;

  function show(hint: PlacementHint | undefined) {
    if (hint || showing) events.show(hint);
    showing = Boolean(hint);
  }

  function cancel() {
    if (pressed) cancelledPointers.add(pressed.pointer.pointerId);
    pressed = undefined;
    show(undefined);
  }

  function begin(pointer: PlacementPointer) {
    cancelledPointers.delete(pointer.pointerId);
    const editor = events.editor();
    if (!editor) return;
    if (pointer.pointerType === 'touch') {
      touches.add(pointer.pointerId);
      if (touches.size > 1) {
        pinching = true;
        cancel();
      }
    }
    if (pinching || pressed || pointer.button !== 0 || !pointer.isPrimary ||
        (pointer.pointerType !== 'touch' && (pointer.ctrlKey || pointer.shiftKey || pointer.metaKey))) return;

    const floor = events.floorAt(pointer);
    const target = editor.catalog ?? events.targetAt(pointer, floor, editor);
    if (!target) return;
    pressed = { pointer, floor, target, moved: false };
  }

  function proposal(editor: PlacementEditor, target: PlacementTarget, position: ScreenPoint, origin?: FloorSample): PlacementHint {
    const floor = events.floorAt(position);
    if (!floor || (target.anchor && target.kind !== 'catalog' && !origin))
      return { target, valid: false, reason: 'Направьте указатель на пол. Для размещения доступен вид сверху или изометрия.' };
    const anchor = target.kind !== 'catalog' && target.anchor && origin ? {
      xMm: target.anchor.xMm + floor.point.xMm - origin.point.xMm,
      zMm: target.anchor.zMm + floor.point.zMm - origin.point.zMm,
    } : floor.point;
    return editor.resolve(target, anchor, floor.toleranceMm);
  }

  function previewCatalog(point: ScreenPoint) {
    const editor = events.editor();
    if (!editor?.catalog || pressed || pinching) return false;
    show(proposal(editor, editor.catalog, point));
    return true;
  }

  function wantsMove(pointer: PlacementPointer) {
    return !pinching && (pressed?.pointer.pointerId === pointer.pointerId ||
      (!pressed && pointer.isPrimary && pointer.pointerType !== 'touch' && pointer.buttons === 0 && !!events.editor()?.catalog));
  }

  function move(pointer: PlacementPointer) {
    if (!wantsMove(pointer)) return;
    if (!pressed) { previewCatalog(pointer); return; }
    const editor = events.editor();
    if (!editor) { cancel(); return; }
    pressed.moved ||= moved(pressed.pointer, pointer);
    if (pressed.moved || pressed.target.kind === 'catalog') show(proposal(editor, pressed.target, pointer, pressed.floor));
  }

  function finishTouch(pointer: PlacementPointer) {
    if (!touches.delete(pointer.pointerId)) return false;
    const wasPinching = pinching;
    if (!touches.size) pinching = false;
    return wasPinching;
  }

  function end(pointer: PlacementPointer) {
    const wasPinching = finishTouch(pointer);
    const wasCancelled = cancelledPointers.delete(pointer.pointerId);
    if (wasPinching || wasCancelled) return true;
    if (!pressed || pressed.pointer.pointerId !== pointer.pointerId) return false;
    const completed = pressed;
    pressed = undefined;
    show(undefined);
    if (!completed.moved && !moved(completed.pointer, pointer) && completed.target.kind !== 'catalog') return false;
    const editor = events.editor();
    if (editor && (completed.target.kind !== 'catalog' || editor.catalog?.id === completed.target.id)) {
      const hint = proposal(editor, completed.target, pointer, completed.floor);
      if (hint.valid) editor.commit(hint);
    }
    return true;
  }

  function cancelPointer(pointer: PlacementPointer) {
    finishTouch(pointer);
    if (pressed?.pointer.pointerId === pointer.pointerId) cancel();
    cancelledPointers.delete(pointer.pointerId);
  }

  function dropCatalog(point: ScreenPoint, token: string) {
    const editor = events.editor();
    if (!editor?.catalog || editor.catalog.id !== token || pressed || pinching) return false;
    show(undefined);
    const hint = proposal(editor, editor.catalog, point);
    if (hint.valid) editor.commit(hint);
    return true;
  }

  return {
    begin, move, end, wantsMove, cancel, cancelPointer, previewCatalog, dropCatalog,
    reset() { cancel(); touches.clear(); pinching = false; },
    leave() { if (!pressed) show(undefined); },
    cameraLock(): 'mouse' | 'touch' | undefined {
      return pressed ? pressed.pointer.pointerType === 'touch' ? 'touch' : 'mouse' : undefined;
    },
  };
}
