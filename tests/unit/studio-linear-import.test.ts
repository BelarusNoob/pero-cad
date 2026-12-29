import { describe, expect, it } from 'vitest';
import { encodeTree, readTree } from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import { importB3d } from '../../packages/web-model/src/b3d-import.js';
import { nativeChild, type NativeNode } from '../../packages/web-model/src/native-artifact.js';
import type { Material, Scene, ScenePanel, Vec3 } from '../../packages/web-model/src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';

function linearExport(finish: Partial<Material> = {}) {
  const moduleId = 'carcass';
  const panel = (id: string, z: number, groupId?: string): ScenePanel => ({
    id, moduleId, groupId, name: id, materialId: 'oak', role: 'loose', plane: 'xy',
    min: [0, 0, z], max: [200, 100, z + 18], holes: [], edges: [],
  });
  const groups = [
    { id: 'rail', name: 'Опора', moduleId, translation: [5, 0, -4] as Vec3 },
    { id: 'slider', name: 'Короб', moduleId, parentId: 'rail', translation: [10, 4, 8] as Vec3,
      linearMotion: { origin: [100, 50, 0], delta: [0, 0, -350] } },
    { id: 'trim', name: 'Накладка', moduleId, parentId: 'slider' },
  ];
  const scene: Scene = {
    name: 'Тумба', units: 'mm', modules: [{ id: moduleId, name: 'Тумба' }], groups,
    materials: [{ id: 'oak', name: 'Дуб', color: '#936a40', thickness: 18, kind: 'board', unit: 'м²', ...finish }],
    panels: [panel('back', 400), panel('face', 0, 'slider')],
    solids: [{ id: 'knob', name: 'Ручка', moduleId, groupId: 'trim', materialId: 'oak',
      min: [90, 40, -20], max: [110, 60, 0], frame: { origin: [100, 50, -20], rotation: [0, 0, 0, 1] },
      geometry: { kind: 'revolution', bottomRadius: 10, topRadius: 10, height: 20 } }],
    bounds: { min: [0, 0, -20], max: [200, 100, 418] },
  };
  return exportB3dBytesForTest(scene);
}

describe.skipIf(!hasB3dExporter)('Импорт линейного хода B3D студии', () => {
  it('сохраняет положение вложенных деталей и ход короба с ручкой, оставляя заднюю стенку на месте', () => {
    const scene = importB3d(linearExport(), 'Тумба');
    const face = scene.panels.find(part => part.sourcePartId === 'face')!;
    const knob = scene.solids![0];
    expect(scene.panels).toHaveLength(2);
    expect(face.min).toEqual([0, 0, 0]);
    expect(knob.min).toEqual([90, 40, -20]);
    expect(knob.geometry.kind).toBe('turned');
    expect(scene.motions).toMatchObject([{ kind: 'drawer', label: 'Короб',
      tracks: [{ type: 'slide', offset: [0, 0, -350], partIds: [face.id, knob.id] }] }]);
    expect(scene.estimatedMotionIds).toBeUndefined();
  });

  it('возвращает текстуру, размеры рисунка и ход после экспорта отделки панели и точёной ручки', () => {
    const texture = { image: 'oak-veneer', rotationDeg: 90, scaleMm: 760, scaleMmY: 455.5 };
    const scene = importB3d(linearExport({
      texture, baseMaterialId: 'oak-base', sourceMaterialId: 'origin/123',
      appearanceEstimate: false, thicknessEstimate: true,
      product: { manufacturer: 'Фабрика', article: 'A-23', decor: 'Дуб', collection: 'Шпон', source: 'Каталог' },
      panelLayers: { core: 'МДФ', front: 'Шпон', back: 'Шпон' },
    }), 'Тумба');
    expect(scene.materials).toHaveLength(2);
    for (const material of scene.materials) expect(material).toMatchObject({
      name: 'Дуб', baseMaterialId: 'oak-base', sourceMaterialId: 'origin/123', appearanceEstimate: false, texture,
    });
    expect(scene.motions).toMatchObject([{ kind: 'drawer', tracks: [{ offset: [0, 0, -350] }] }]);
  });

  it('отклоняет чужие и неполные записи свойств на детали с текстурой', () => {
    const bytes = linearExport({ texture: { image: 'oak-veneer', rotationDeg: 90 } });
    for (const [key, value] of [
      ['PHOTO_MOTION_JSON', '{}'], ['PERO_SKETCH_ONLY', '1'], ['PERO_TEXTURE_OTHER', '0'],
      ['PERO_TEXTURE_ROTATION_DEG', ''], ['PERO_TEXTURE_SCALE_MM', '0'],
      ['PERO_MATERIAL_BASE_ID', 'base'], ['PERO_MATERIAL_BACK_FACE', 'Шпон'],
    ]) {
      const tree = readTree(bytes);
      const root = nativeChild(tree.document, 'Model')!.children[0];
      const part = nativeChild(root, 'Objs')!.children[0];
      const vars = nativeChild(nativeChild(part, 'Params'), 'User')!.children;
      const row = vars.pop()!;
      if (key.startsWith('PERO_TEXTURE_')) vars.push(row);
      else vars.splice(3, 0, row);
      nativeChild(row, 'Name')!.value = key;
      nativeChild(row, 'Value')!.value = value;
      expect(() => importB3d(encodeTree(tree), 'Тумба'), key).toThrow(/Проверка B3D/u);
    }
  });

  it('отклоняет посторонние блоки 1005 и не позволяет обойти проверку эскиза', () => {
    const bytes = linearExport();
    const property = (node: NativeNode) => nativeChild(nativeChild(node, 'Params'), 'User')!.children[0];
    for (const change of [
      (root: NativeNode) => { nativeChild(property(root), 'Value')!.value = 'sketch'; },
      (root: NativeNode) => { nativeChild(property(root), 'Name')!.value = 'OTHER_MODULE'; },
      (root: NativeNode) => { nativeChild(root, 'ID')!.value = 150; },
      (root: NativeNode) => { nativeChild(root, 'JointLength')!.value = 1; },
      (root: NativeNode) => { nativeChild(nativeChild(root, 'Trans'), 'X')!.value = 10; },
      (root: NativeNode) => { nativeChild(property(nativeChild(root, 'Objs')!.children[0]), 'Name')!.value = 'OTHER_PART'; },
    ]) {
      const tree = readTree(bytes);
      change(nativeChild(tree.document, 'Model')!.children[0]);
      expect(() => importB3d(encodeTree(tree), 'Тумба'), change.toString()).toThrow(/Проверка B3D/u);
    }
  });

  it('отклоняет неоднозначный, скрытый или неподдерживаемый ход', () => {
    const bytes = linearExport();
    for (const alteration of ['Shift', 'Limit', 'type', 'tag', 'hidden', 'duplicate', 'missing', 'range', 'zero']) {
      const tree = readTree(bytes);
      const module = nativeChild(tree.document, 'Model')!.children[0];
      const rail = nativeChild(module, 'Objs')!.children[1];
      const slider = nativeChild(rail, 'Objs')!.children[0];
      const animation = nativeChild(slider, 'Anim')!;
      const start = nativeChild(animation, 'AxisStart')!, end = nativeChild(animation, 'AxisEnd')!;
      if (alteration === 'Shift' || alteration === 'Limit') {
        const extra = { name: alteration, value: 5, children: [] };
        tree.tags.set(extra, 5);
        animation.children.push(extra);
      } else if (alteration === 'type') nativeChild(animation, 'AnimType')!.value = 1;
      else if (alteration === 'tag') tree.tags.set(nativeChild(animation, 'AnimType')!, 4);
      else if (alteration === 'hidden') tree.header.children.push(animation);
      else if (alteration === 'duplicate') slider.children.push(animation);
      else if (alteration === 'missing') slider.children.splice(slider.children.indexOf(animation), 1);
      else if (alteration === 'range') nativeChild(end, 'z')!.value = 15_000;
      else if (alteration === 'zero') nativeChild(end, 'z')!.value = nativeChild(start, 'z')!.value;
      expect(() => importB3d(encodeTree(tree), 'Тумба'), alteration).toThrow(/Проверка B3D/u);
    }
  });
});
