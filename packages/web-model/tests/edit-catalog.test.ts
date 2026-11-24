import { describe, expect, it } from 'vitest';
import { rectangle } from '../src/contours.js';
import { editToolCatalog, inspectForEdit } from '../src/edit-catalog.js';
import { sceneEditOperations, sceneEditSchema } from '../src/scene-edits-schema.js';
import type { Scene, ScenePanel } from '../src/spec.js';

function panel(id: string, name: string, moduleId = 'case-a', overrides: Partial<ScenePanel> = {}): ScenePanel {
  return {
    id, name, moduleId, materialId: 'board-oak', role: 'shelf', plane: 'xy',
    min: [10, 20, 30], max: [310, 120, 48], edges: [], holes: [], ...overrides,
  };
}

function fixture(): Scene {
  return {
    name: 'Проверка каталога', units: 'mm',
    modules: [{ id: 'case-a', name: 'Шкаф' }, { id: 'case-b', name: 'Витрина' }],
    groups: [
      { id: 'case-a/drawer', name: 'Ящик', moduleId: 'case-a', properties: { BAZIS_AUTO_ROLE: 'drawer' } },
      { id: 'case-a/pull', name: 'Ручка', moduleId: 'case-a', parentId: 'case-a/drawer' },
    ],
    materials: [
      { id: 'board-oak', name: 'ЛДСП дуб', kind: 'board', color: '#af9b70', thickness: 18, unit: 'м²' },
      { id: 'metal-brass', name: 'Латунь', kind: 'metal', color: '#a68640', thickness: 0, unit: 'м²' },
    ],
    panels: [
      panel('case-a/shelf', 'Левая полка'),
      panel('case-b/shelf', 'Правая полка', 'case-b'),
      panel('case-a/facade', 'Фасад ящика', 'case-a', {
        role: 'drawer-front', groupId: 'case-a/drawer',
        edges: [{ contourIndex: 0, segmentIndex: 1, materialId: 'edge-oak', thickness: 1, width: 20 }],
        holes: [{ center: [100, 50], diameter: 5, depth: 18, face: 'min' }],
        milling: [{ id: 'belt', name: 'Пояс', face: 'max', path: rectangle(300, 100), profile: [[-5, 0], [0, 3], [5, 0]] }],
      }),
      panel('case-b/bent-front', 'Гнутый фасад', 'case-b', {
        role: 'front', bend: { center: [0, 0], outerRadius: 210, thickness: 18, startDegrees: 0, arcDegrees: 69 },
      }),
    ],
    solids: [
      {
        id: 'case-a/pull/bar', name: 'Перекладина', moduleId: 'case-a', role: 'handle',
        materialId: 'metal-brass', groupId: 'case-a/pull', min: [100, 61, 5], max: [220, 71, 17],
        frame: { origin: [100, 65, 11], rotation: [0, 0, 0, 1] },
        geometry: { kind: 'turned', profile: [{ type: 'circle', center: [30, 50], radius: 4 }] },
      },
      {
        id: 'case-a/profile', name: 'Направляющая', moduleId: 'case-a', role: 'hardware_proxy',
        materialId: 'metal-brass', min: [15, 11, 31], max: [31, 45, 281],
        frame: { origin: [15, 11, 31], rotation: [0, 0, 0, 1] },
        geometry: { kind: 'extrusion', height: 250, contours: [rectangle(16, 34)] },
      },
    ],
    bounds: { min: [10, 11, 5], max: [310, 120, 281] },
    motions: [{
      id: 'drawer-motion', label: 'Открыть ящик', kind: 'drawer', base: 0,
      tracks: [{ type: 'slide', partIds: ['case-a/facade', 'case-a/pull/bar'], offset: [0, 0, -180] }],
    }],
  };
}

describe('Инспекция сцены для редактирования', () => {
  it('показывает иерархию, реальные диапазоны и движение группы', () => {
    const scene = fixture();
    const before = JSON.stringify(scene);
    const overview = inspectForEdit(scene);
    expect(overview).toMatchObject({ status: 'browse', units: 'mm', total: 2, items: [
      { id: 'case-a', partCount: 4, childCount: 3, bounds: { min: [10, 11, 5], max: [310, 120, 281] } },
      { id: 'case-b', partCount: 2, childCount: 2 },
    ] });
    const drawer = inspectForEdit(scene, { scopeId: 'case-a/drawer' });
    expect(drawer.items.map((item) => item.id)).toEqual(['case-a/pull', 'case-a/facade']);
    expect(inspectForEdit(scene, { id: 'case-a/pull' })).toMatchObject({
      status: 'found', items: [{
        id: 'case-a/pull', kind: 'group', role: 'handle', parentId: 'case-a/drawer',
        bounds: { min: [100, 61, 5], max: [220, 71, 17] }, center: [160, 66, 11],
        ancestors: [{ id: 'case-a/drawer' }, { id: 'case-a' }],
        motionIds: ['drawer-motion'], sections: { motion: { total: 1, items: [{ type: 'slide', offset: [0, 0, -180] }] } },
      }],
    });
    expect(JSON.stringify(scene)).toBe(before);
  });

  it('различает точный id, синонимы, неоднозначность и отсутствующие цели', () => {
    const scene = fixture();
    const shelves = inspectForEdit(scene, { text: 'полки', kind: 'panel' });
    expect(shelves.status).toBe('ambiguous');
    expect(shelves.items.map((item) => item.id)).toEqual(['case-a/shelf', 'case-b/shelf']);
    expect(inspectForEdit(scene, { text: 'shelves', scopeId: 'case-b', kind: 'panel' })).toMatchObject({
      status: 'found', items: [{ id: 'case-b/shelf' }],
    });
    expect(inspectForEdit(scene, { text: 'латунная ручка', kind: 'solid' })).toMatchObject({
      status: 'found', items: [{ id: 'case-a/pull/bar', role: 'handle' }],
    });
    expect(inspectForEdit(scene, { text: 'профиль', kind: 'solid' })).toMatchObject({
      status: 'found', items: [{ id: 'case-a/profile' }],
    });
    expect(inspectForEdit(scene, { text: 'case-a/facade' })).toMatchObject({ status: 'found', total: 1 });
    expect(inspectForEdit(scene, { ids: ['case-a/facade', 'case-b/shelf', 'missing'] })).toMatchObject({
      status: 'partial', total: 2, missingIds: ['missing'],
    });
    expect(inspectForEdit(scene, { scopeId: 'unknown' })).toMatchObject({ status: 'not-found', missingIds: ['unknown'] });
    expect(inspectForEdit(scene, { text: 'подлокотник' })).toMatchObject({ status: 'not-found', total: 0, items: [] });
  });

  it('показывает кромку с номером сегмента, присадку и страницы геометрии', () => {
    const scene = fixture();
    const { items } = inspectForEdit(scene, { id: 'case-a/facade' });
    expect(items[0]).toMatchObject({
      target: { kind: 'part', id: 'case-a/facade' }, kind: 'panel',
      material: { id: 'board-oak' }, geometry: { plane: 'xy', localSize: { u: 300, v: 100, thickness: 18 } },
      sections: {
        contours: { total: 4 },
        edges: { total: 1, items: [{ contourIndex: 0, segmentIndex: 1, segment: { start: [300, 0], end: [300, 100] } }] },
        holes: { total: 1, items: [{ index: 0, center: [100, 50], depth: 18 }] },
        milling: { total: 1, items: [{ id: 'belt', face: 'max', pathSegmentCount: 4, profile: [[-5, 0], [0, 3], [5, 0]] }] },
      },
    });
    const crossing = inspectForEdit(scene, {
      id: 'case-a/facade', section: 'milling-path', operationId: 'belt', sectionOffset: 2, sectionLimit: 1,
    });
    expect(crossing.items[0]).toMatchObject({
      sections: { 'milling-path': { total: 4, offset: 2, nextOffset: 3, items: [{ operationId: 'belt', segmentIndex: 2 }] } },
    });
    expect(inspectForEdit(scene, { id: 'case-a/pull/bar' }).items[0]).toMatchObject({
      geometry: { kind: 'turned' }, sections: { profile: { total: 1, items: [{ segment: { type: 'circle' } }] } },
    });
  });

  it('выводит только реально зарегистрированные операции и учитывает вид детали', () => {
    const rules = editToolCatalog();
    expect(rules.map((rule) => rule.action)).toEqual(sceneEditOperations.map((rule) => rule.action));
    expect(rules.map((rule) => rule.action).sort()).toEqual(sceneEditSchema.options.map((option) => option.shape.action.value).sort());
    expect(rules.find((rule) => rule.action === 'translate')?.parameters).toEqual([{ key: 'delta', required: true }]);
    expect(rules.find((rule) => rule.action === 'moveTo')?.parameters).toContainEqual({ key: 'anchor', required: false });
    const { items: [flat, bent, solid] } = inspectForEdit(fixture(), {
      ids: ['case-a/facade', 'case-b/bent-front', 'case-a/pull/bar'],
    });
    expect(flat.editActions).toContain('resizePanel');
    expect(bent.editActions).not.toContain('resizePanel');
    expect(solid.editActions).toContain('translate');
    expect(solid.editActions).not.toContain('setEdge');
  });

  it('ограничивает страницы списков и подробностей даже на 5000 частях', () => {
    const scene = fixture();
    scene.modules = [{ id: 'case-a', name: 'Большой корпус' }];
    scene.groups = [];
    scene.solids = [];
    scene.motions = [];
    scene.panels = Array.from({ length: 5000 }, (_, i) => panel('part-' + i, 'Полка ' + i));
    const overview = inspectForEdit(scene);
    expect(overview).toMatchObject({ total: 1, items: [{ id: 'case-a', partCount: 5000 }] });
    const browse = inspectForEdit(scene, { kind: 'panel', limit: 4, offset: 100 });
    expect(browse).toMatchObject({ total: 5000, offset: 100, nextOffset: 104 });
    expect(browse.items.map((item) => item.id)).toEqual(['part-100', 'part-101', 'part-102', 'part-103']);
    const detail = inspectForEdit(scene, { kind: 'panel', detail: true, limit: 40 });
    expect(detail.nextOffset).toBe(6);
    expect(detail.items).toHaveLength(6);
  });
});
