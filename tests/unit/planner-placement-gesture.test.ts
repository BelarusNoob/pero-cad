import { describe, expect, it, vi } from 'vitest';
import { createPlacementGesture } from '../../apps/web/src/planner-placement-gesture.js';
import type { PlacementPointer } from '../../apps/web/src/planner-placement-gesture.js';
import type { PlacementEditor, PlacementHint, PlacementTarget } from '../../apps/web/src/planner-placement-editor-types.js';

const block: PlacementTarget = { kind: 'block', id: 'cabinet', anchor: { xMm: 800, zMm: 350 } };
const door: PlacementTarget = { kind: 'door', id: 'door', anchor: { xMm: 900, zMm: 520 } };
const catalog: PlacementTarget = { kind: 'catalog', id: 'incoming' };

const event = (clientX: number, patch: Partial<PlacementPointer> = {}): PlacementPointer => ({
  clientX, clientY: 15, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, ...patch,
});

function fixture(initial = block) {
  const preview = vi.fn<(hint: PlacementHint | undefined) => void>(), commit = vi.fn();
  const resolve = vi.fn<PlacementEditor['resolve']>((target, point) => ({
    target, valid: point.xMm < 1300, wallId: 'angled', offsetMm: point.xMm,
    ...(point.xMm >= 1300 && { reason: 'Блоки пересекаются.' }),
  }));
  const editor: PlacementEditor = { byPartId: new Map(), pending: [], resolve, commit };
  const select = vi.fn(() => initial);
  const drag = createPlacementGesture({ editor: () => editor, targetAt: select, show: preview,
    floorAt: ({ clientX, clientY }) => ({ point: { xMm: clientX * 10, zMm: clientY * 10 }, toleranceMm: 80 }) });
  return { drag, editor, preview, resolve, commit, select };
}

describe('Перетаскивание объектов на плоскости конструктора', () => {
  it('сохраняет короткий выбор и переносит схваченный блок без скачка в точку указателя', () => {
    const { drag, commit, resolve } = fixture();
    drag.begin(event(20));
    expect(drag.cameraLock()).toBe('mouse');
    drag.move(event(23));
    expect(drag.end(event(23))).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    drag.begin(event(20));
    drag.move(event(36));
    expect(resolve).toHaveBeenLastCalledWith(block, { xMm: 960, zMm: 350 }, 80);
    expect(drag.end(event(42))).toBe(true);
    expect(commit).toHaveBeenCalledWith({ target: block, valid: true, wallId: 'angled', offsetMm: 1020 });
    expect(drag.cameraLock()).toBeUndefined();
  });

  it('проверяет последнюю точку на отпускании и не сохраняет последний допустимый черновик при пересечении', () => {
    const { drag, commit, preview } = fixture(door);
    drag.begin(event(20));
    drag.move(event(37));
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ target: door, valid: true }));
    drag.move(event(80));
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ target: door, valid: false, reason: 'Блоки пересекаются.' }));
    expect(drag.end(event(80))).toBe(true);
    expect(commit).not.toHaveBeenCalled();
    expect(preview).toHaveBeenLastCalledWith(undefined);
  });

  it('снимает захват объекта при втором пальце и не применяет ни один остаточный указатель', () => {
    const { drag, commit, preview } = fixture(door);
    const finger = { pointerType: 'touch' };
    drag.begin(event(20, finger));
    drag.move(event(36, finger));
    expect(drag.cameraLock()).toBe('touch');
    drag.begin(event(60, { ...finger, pointerId: 2, isPrimary: false }));
    expect(drag.cameraLock()).toBeUndefined();
    expect(preview).toHaveBeenLastCalledWith(undefined);
    expect(drag.end(event(60, { ...finger, pointerId: 2, isPrimary: false }))).toBe(true);
    drag.move(event(42, finger));
    expect(drag.end(event(42, finger))).toBe(true);
    expect(commit).not.toHaveBeenCalled();
  });

  it('подводит новый блок напрямую под указатель и размещает его тапом или проверенным сбросом', () => {
    const { drag, editor, commit, resolve, select } = fixture();
    editor.catalog = catalog;
    drag.move(event(62, { buttons: 0 }));
    expect(resolve).toHaveBeenLastCalledWith(catalog, { xMm: 620, zMm: 150 }, 80);
    drag.begin(event(70, { pointerType: 'touch' }));
    expect(drag.end(event(70, { pointerType: 'touch' }))).toBe(true);
    expect(commit).toHaveBeenLastCalledWith({ target: catalog, valid: true, wallId: 'angled', offsetMm: 700 });
    expect(select).not.toHaveBeenCalled();
    expect(drag.dropCatalog(event(91), 'не тот объект')).toBe(false);
    expect(drag.dropCatalog(event(89), catalog.id)).toBe(true);
    expect(commit).toHaveBeenLastCalledWith({ target: catalog, valid: true, wallId: 'angled', offsetMm: 890 });
  });
});
