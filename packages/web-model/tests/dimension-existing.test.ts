import { describe, expect, it } from 'vitest';
import { buildReviewedComponent, isExistingComponentDimensionRequest, reviewExistingComponent } from '../src/dimension-existing.js';
import { applyDimensionCorrections, readDimensionCorrections } from '../src/dimension-review-edits.js';
import type { WebTurnInput } from '../src/planner.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema, type WebSpec } from '../src/spec.js';

const turn = (text: string, current: WebSpec | null): WebTurnInput => ({ text, current, images: [], history: [] });
const shelf = (id: string, name: string, x: number) => ({ id, name, x, y: 600, plane: 'xz', role: 'shelf',
  uSize: 600, vSize: 350, thickness: 18, materialId: 'board-light-laminate-18' });
const fixture = () => webSpecSchema.parse({ version: 1, name: 'Мебель', modules: [
  { id: 'left', name: 'Левый шкаф', width: 700, height: 1100, depth: 410, shelves: 2, doors: 2 },
  { id: 'right', name: 'Правый шкаф', x: 1450, width: 900, height: 1200, depth: 430, shelves: 2, doors: 2, partitions: 1 },
], panels: [shelf('top-shelf', 'Настенная полка', 2600)], objectEdits: [
  { action: 'setAppearance', target: { kind: 'part', id: 'top-shelf/panel' }, color: '#b3a098' },
] });

describe('согласование размера отдельной существующей детали', () => {
  it('сопоставляет вторую полку, секцию и шкаф, измеряет только запрошенную ось', () => {
    const spec = fixture();
    const draft = reviewExistingComponent(turn('Оцени глубину второй полки в секции 2 правого шкафа.', spec));
    expect(draft?.groups).toEqual([{
      id: 'right/shelf-1-2', label: 'Полка 2 / секция 2 · Правый шкаф',
      dimensions: [{ id: 'right/shelf-1-2:vSize', label: 'Глубина', valueMm: 406, source: 'measured',
        basis: 'Измерено в текущей CAD-редакции детали.' }],
    }]);
    expect(draft?.snapshot).toMatchObject({ kind: 'component', bindings: [{ row: 'right/shelf-1-2:vSize', partId: 'right/shelf-1-2', axis: 'vSize' }] });
    expect(buildReviewedComponent(draft!).spec).toEqual(spec);
  });

  it('принимает только явные наборы и оставляет неразличимые и отсутствующие детали для уточнения', () => {
    const spec = fixture();
    for (const text of ['Оцени ширину полки.', 'Оцени ширину полки «Нет такой полки».',
      'Оцени глубину второй полки.', 'Оцени ширину полки «Неизвестный корпус».',
      'Оцени ширину полки с ID missing.', 'Измерь высоту полки от пола.', 'Оцени ширину полки и глубину перегородки.']) {
      const input = turn(text, spec);
      expect(isExistingComponentDimensionRequest(input), text).toBe(true);
      expect(reviewExistingComponent(input), text).toBeUndefined();
    }
    const right = reviewExistingComponent(turn('Измерь глубину всех полок правого шкафа.', spec));
    expect(right?.groups.map(group => group.id)).toEqual(['right/shelf-0-1', 'right/shelf-0-2', 'right/shelf-1-1', 'right/shelf-1-2']);
    expect(isExistingComponentDimensionRequest(turn('Оцени габариты шкафа.', spec))).toBe(false);
    expect(isExistingComponentDimensionRequest(turn('Дай примерный размер новой полки.', spec))).toBe(false);
    expect(isExistingComponentDimensionRequest(turn('Оцени размер полки.', null))).toBe(false);
    expect(isExistingComponentDimensionRequest(turn('Измени ширину корпуса до 800 мм.', spec))).toBe(false);
  });

  it('сохраняет одну исходную отделку/посадку и применяет подтверждённую поправку к точному partId', () => {
    const spec = fixture();
    const before = compileScene(spec);
    const draft = reviewExistingComponent(turn('Оцени ширину и глубину детали с ID top-shelf.', spec))!;
    expect(draft.groups.flatMap(group => group.dimensions).map(row => [row.label, row.valueMm])).toEqual([['Ширина', 600], ['Глубина', 350]]);
    const changes = readDimensionCorrections('Ширина настенной полки 645 мм, глубина 330 мм.', draft.groups);
    expect(changes?.length).toBe(2);
    draft.groups = applyDimensionCorrections(draft.groups, changes!);
    expect(draft.groups[0].dimensions.map(value => value.source)).toEqual(['user', 'user']);
    const result = buildReviewedComponent(draft);
    const after = compileScene(result.spec);
    const target = after.panels.find(part => part.id === 'top-shelf/panel')!;
    expect(result.spec.objectEdits?.slice(0, 1)).toEqual(spec.objectEdits);
    expect(result.spec.panels).toEqual(spec.panels);
    expect(target.min).toEqual([2600, 600, 0]);
    expect(target.max).toEqual([3245, 618, 330]);
    expect(target.materialId).toEqual(before.panels.find(part => part.id === target.id)?.materialId);
    expect(after.panels.filter(part => part.id !== target.id)).toEqual(before.panels.filter(part => part.id !== target.id));
  });

  it('читает ширину сохранившейся дверной оси при повороте корпуса и удерживает правую петлю', () => {
    const spec = webSpecSchema.parse({ version: 1, name: 'Мебель', modules: [{ id: 'turn', name: 'Шкаф', x: 1000, y: 10, z: 1000,
      yaw: 90, width: 600, height: 720, depth: 400, doors: 1, hingeSides: ['right'] }] });
    const draft = reviewExistingComponent(turn('Оцени ширину створки.', spec))!;
    expect(draft.groups[0].dimensions[0]).toMatchObject({ label: 'Ширина', valueMm: 596 });
    expect(draft.snapshot).toMatchObject({ bindings: [{ partId: 'turn/door-0', axis: 'vSize' }] });
    const before = compileScene(spec);
    const selected = before.panels.find(panel => panel.id === 'turn/door-0')!;
    const hinge = before.motions!.find(motion => motion.id === 'turn/door-0')!.tracks[0];
    const changes = readDimensionCorrections('Ширина створки 590 мм.', draft.groups)!;
    const revised = buildReviewedComponent({ ...draft, groups: applyDimensionCorrections(draft.groups, changes) });
    const after = compileScene(revised.spec);
    const changed = after.panels.find(panel => panel.id === selected.id)!;
    expect(changed.max[2] - changed.min[2]).toBe(590);
    expect(after.motions).toEqual(before.motions);
    expect(hinge.type).toBe('hinge');
    if (hinge.type === 'hinge') expect([changed.min[2], changed.max[2]]).toContain(hinge.pivot[2]);
  });

  it('меряет фактический локальный размер повёрнутой свободной панели и проверяет точную мировую ось', () => {
    const spec = webSpecSchema.parse({ version: 1, name: 'Модель', panels: [{ id: 'accent', name: 'Боковая панель', plane: 'xy',
      uSize: 600, vSize: 400, thickness: 18, materialId: 'board-light-laminate-18', role: 'loose',
      rotation: [0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)] }] });
    const result = reviewExistingComponent(turn('Оцени ширину панели «Боковая панель».', spec));
    expect(result?.groups[0].dimensions[0]).toMatchObject({ valueMm: 600, label: 'Ширина' });
    expect(reviewExistingComponent(turn('Оцени размер панели по Y.', spec))?.groups[0].dimensions[0]).toMatchObject({ valueMm: 400, label: 'Размер по Y' });
    expect(reviewExistingComponent(turn('Оцени размер панели по X.', spec))).toBeUndefined();
  });

  it('показывает заданный пользователем размер и отклоняет пересечение или неподдерживаемую обработку', () => {
    const spec = fixture();
    const draft = reviewExistingComponent(turn('Оцени ширину первой полки левого шкафа, ширина 68 см.', spec))!;
    expect(draft.groups[0].dimensions[0]).toMatchObject({ valueMm: 680, source: 'user' });
    expect(() => buildReviewedComponent(draft)).toThrow(/пересекает деталь/u);
    const bend = webSpecSchema.parse({ version: 1, name: 'Тумба', panels: [{ id: 'curved', name: 'Гнутая створка', plane: 'xy',
      uSize: 350, vSize: 420, thickness: 16, materialId: 'board-white', role: 'front', bend: { outerRadius: 200, startDegrees: 0, arcDegrees: 120 } }] });
    expect(reviewExistingComponent(turn('Оцени ширину створки.', bend))).toBeUndefined();
    const height = reviewExistingComponent(turn('Измерь высоту створки.', bend))!;
    expect(height.groups[0].dimensions[0].valueMm).toBe(420);
    expect(buildReviewedComponent(height).spec).toEqual(bend);
    height.groups[0].dimensions[0].valueMm = 410;
    expect(() => buildReviewedComponent(height)).toThrow(/прямоугольный внешний контур/u);
  });
});
