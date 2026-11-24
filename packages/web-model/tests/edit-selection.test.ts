import { describe, expect, it } from 'vitest';
import { editExisting, editObjectsSchema } from '../src/edit-plan.js';
import { expandSelectionEdits, selectionEditSchema } from '../src/edit-selection.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema } from '../src/spec.js';

const translate = (kind: string, ids: string[], delta = [0, 0, 75]) => ({ action: 'translate', kind, ids, params: { delta } });
const panel = (id: string, x: number, groupId?: string) => ({ id, name: id, x, groupId,
  plane: 'xy', uSize: 240, vSize: 150, thickness: 18, materialId: 'board-oak' });

describe('Компактные операции над выборкой', () => {
  it('переносит набор независимых модулей и сохраняет порядок штатных операций', () => {
    const modules = Array.from({ length: 17 }, (_, index) => ({ id: `case-${index + 1}`, name: `Шкаф ${index + 1}`,
      x: index * 480, z: 10, width: 480, height: 840, depth: 500 }));
    const original = webSpecSchema.parse({ version: 1, name: 'Ряд шкафов', modules });
    const before = compileScene(original);
    const ids = modules.slice(0, 16).map(module => module.id);
    const changes = [translate('module', ids), { action: 'setMaterial', kind: 'module', ids: [ids[0]], params: { materialId: 'board-white' } }];
    const expanded = expandSelectionEdits({ changes });
    expect(expanded.operations).toEqual([
      ...ids.map(id => ({ action: 'translate', target: { kind: 'module', id }, params: { delta: [0, 0, 75] } })),
      { action: 'setMaterial', target: { kind: 'module', id: ids[0] }, params: { materialId: 'board-white' } },
    ]);
    const next = editExisting(original, expanded);
    expect(original.objectEdits).toBeUndefined();
    expect(next.changed).toBe(true);
    for (const previous of before.panels) {
      const after = next.scene.panels.find(part => part.id === previous.id)!;
      const shift = ids.includes(after.moduleId) ? 75 : 0;
      expect(after.min).toEqual([previous.min[0], previous.min[1], previous.min[2] + shift]);
      expect(after.max).toEqual([previous.max[0], previous.max[1], previous.max[2] + shift]);
    }
    expect(next.scene.panels.find(part => part.moduleId === ids[0])?.materialId).toBe('board-white');
  });

  it('передаёт кромку по исходным панелям и отклоняет ошибочные механические параметры в editExisting', () => {
    const original = webSpecSchema.parse({ version: 1, name: 'Две панели', panels: [panel('a', 0), panel('b', 300)] });
    const changes = [{ action: 'setEdge', kind: 'panel', ids: ['a', 'b'], params: {
      selector: { kind: 'side', side: 'top' }, edge: { materialId: 'edge-oak', thickness: 1 },
    } }];
    const result = editExisting(original, expandSelectionEdits({ changes }));
    expect(result.scene.panels.map(part => part.edges.map(edge => edge.thickness))).toEqual([[1], [1]]);
    const invalid = expandSelectionEdits({ changes: [translate('panel', ['a', 'b'], [5, 0])] });
    expect(() => editExisting(original, invalid)).toThrow(/translate для a\/panel/u);
  });

  it('различает исходную сборку и физический узел с тем же id', () => {
    const original = webSpecSchema.parse({ version: 1, name: 'Библиотечная тумба', assemblies: [
      { id: 'round', name: 'Тумба', template: 'round-drawer-430' },
    ] });
    const changes = [
      { action: 'setParameters', kind: 'assembly', ids: ['round'], params: { x: 17 } },
      translate('assembly', ['round'], [25, 0, 0]),
    ];
    const expanded = expandSelectionEdits({ changes });
    expect(expanded.operations.map(op => op.target.kind)).toEqual(['assembly', 'module']);
    const next = editExisting(original, expanded);
    expect(next.spec.assemblies?.[0].x).toBe(17);
    expect(next.scene.bounds.min[0]).toBeCloseTo(compileScene(original).bounds.min[0] + 42, 7);
  });

  it('разрешает одиночное перемещение группы и исключает несколько вложенных выборок', () => {
    const original = webSpecSchema.parse({ version: 1, name: 'Вложенная группа',
      groups: [{ id: 'parent', name: 'Внешний узел' }, { id: 'child', name: 'Внутренний узел', parentId: 'parent' }],
      panels: [panel('face', 0, 'child')],
    });
    const moved = editExisting(original, expandSelectionEdits({ changes: [translate('group', ['parent'])] }));
    expect(moved.scene.panels[0].min[2]).toBe(75);
    expect(() => expandSelectionEdits({ changes: [translate('group', ['parent', 'child'])] })).toThrow(/состав вложенных/u);
    expect(() => expandSelectionEdits({ changes: [translate('group', ['parent']), translate('part', ['face/panel'])] })).toThrow(/состав вложенных/u);
    expect(() => expandSelectionEdits({ changes: [translate('group', ['parent']), translate('group', ['child'])] })).toThrow(/состав вложенных/u);
  });

  it('использует общий предел операций и сообщает адрес повторившегося идентификатора', () => {
    const ids = Array.from({ length: 64 }, (_, index) => `part-${index + 1}/panel`);
    const changes = [translate('part', ids.slice(0, 32)), translate('part', ids.slice(32))];
    const accepted = expandSelectionEdits({ changes });
    expect(accepted.operations).toHaveLength(64);
    expect(editObjectsSchema.parse(accepted)).toEqual(accepted);
    expect(() => expandSelectionEdits({ changes: [...changes, translate('solid', ['extra'])] })).toThrow(/64 операций/u);
    const repeated = selectionEditSchema.safeParse({ changes: [translate('part', ['a/panel', 'a/panel'])] });
    expect(repeated.success).toBe(false);
    if (!repeated.success) expect(repeated.error.issues).toContainEqual(expect.objectContaining({ path: ['changes', 0, 'ids', 1] }));
    expect(() => expandSelectionEdits({ changes: [translate('part', ['a/panel', 'a'])] })).toThrow(/a\/panel повторяется/u);
    expect(() => expandSelectionEdits({ changes: [translate('part', ['a', 'a/solid'])] })).toThrow(/a\/solid повторяется/u);
    expect(selectionEditSchema.safeParse({ changes: [translate('part', [])] }).success).toBe(false);
    expect(selectionEditSchema.safeParse({ changes: [] }).success).toBe(false);
  });

  it('сохраняет реестр штатных действий и оставляет присадку персональной для крепления', () => {
    const actions = editObjectsSchema.shape.operations.element.shape.action.options;
    const changes = actions.map(action => ({ action, kind: 'part', ids: ['node/panel'], params: {} }));
    expect(expandSelectionEdits({ changes }).operations.map(op => op.action)).toEqual(actions);
    expect(selectionEditSchema.safeParse({ changes: [{ ...changes[0], action: 'unknown' }] }).success).toBe(false);
    expect(() => expandSelectionEdits({ changes: [{ action: 'relocateMount', kind: 'part', ids: ['a/panel', 'b/panel'],
      params: { host: 'host/panel', holeIndices: [0], deltaUV: [6, 0] },
    }] })).toThrow(/с собственной|с её собственной присадкой/u);
  });
});
