import { describe, expect, it } from 'vitest';
import { compileWebModel } from '../src/index.js';
import { alignKitchenStoneDirection, kitchenStoneDirection } from '../src/kitchen-stone-direction.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema, type Scene } from '../src/spec.js';
import { getTextureAsset } from '../src/texture-library.js';

const image = 'light-travertine-grain';
const materialId = 'worktop-quartz-travertine-light-20';
const request = 'Исправь только направление прожилок светлого травертина. На всех вертикальных деталях рисунок направь вверх. ' +
  'На столешницах и отдельном подоконнике — вдоль длинной стороны.';
const target = (name: string) => ({ kind: 'part' as const, id: name + '/panel' });

function fixture() {
  const base = { plane: 'xy', uSize: 1400, vSize: 420, thickness: 20, materialId };
  return webSpecSchema.parse({ version: 1, name: 'Травертин после поворота деталей', panels: [
    { ...base, id: 'cladding', name: 'Наружная облицовка' },
    { ...base, id: 'counter', name: 'Столешница', role: 'countertop', y: 1000 },
    { ...base, id: 'sill', name: 'Подоконник', plane: 'xz', role: 'countertop', y: 1500 },
    { ...base, id: 'tilted', name: 'Наклонная деталь', x: 1600 },
    { ...base, id: 'oak', name: 'Дубовая деталь', x: 3100, materialId: 'front-oak-veneer-19' },
    { ...base, id: 'mixed', name: 'Дубовая фактура на плите', x: 4600 },
  ], objectEdits: [
    { action: 'rotate', target: target('cladding'), axis: [0, 1, 0], angleDeg: 90, pivot: [0, 0, 0] },
    { action: 'rotate', target: target('counter'), axis: [1, 0, 0], angleDeg: -90, pivot: [0, 1000, 0] },
    { action: 'rotate', target: target('counter'), axis: [0, 1, 0], angleDeg: 90, pivot: [0, 1000, 0] },
    { action: 'rotate', target: target('tilted'), axis: [1, 0, 0], angleDeg: 45, pivot: [1600, 0, 0] },
    { action: 'setAppearance', target: target('cladding'), color: '#ad8b74', texture: { image, rotationDeg: 90, scaleMm: 860 } },
    { action: 'setAppearance', target: target('counter'), color: '#cbbba6', texture: { image, rotationDeg: 90, scaleMm: 970 } },
    { action: 'setAppearance', target: target('tilted'), texture: { image, rotationDeg: 90, scaleMm: 1100 } },
    { action: 'setAppearance', target: target('mixed'), texture: { image: 'pale-oak-grain', rotationDeg: 90, scaleMm: 980 } },
  ] });
}

function finish(scene: Scene, name: string) {
  const panel = scene.panels.find(part => part.id === target(name).id)!;
  return scene.materials.find(material => material.id === panel.materialId)!;
}

describe('Направление рисунка светлого травертина', () => {
  it('принимает групповую просьбу, в том числе раздельно по стенкам и столешницам', () => {
    expect(kitchenStoneDirection(request)).toEqual({ vertical: 'up', horizontal: 'along' });
    expect(kitchenStoneDirection('У светлого травертина прожилки вертикально.')).toEqual({ vertical: 'up' });
    expect(kitchenStoneDirection('Рисунок вертикальных деталей направь вверх.')).toEqual({ vertical: 'up' });
    expect(kitchenStoneDirection('Фактура светлого травертина на всех вертикальных панелях поперёк, на горизонтальных плитах по короткой стороне.'))
      .toEqual({ vertical: 'across', horizontal: 'across' });
  });

  it.each([
    'Не направляй прожилки травертина вверх.',
    'Рисунок вертикальных панелей вверх не направляй.',
    'Не меняй рисунок травертина. На столешницах и подоконнике — вдоль длинной стороны.',
    'Поверни рисунок травертина на 45 градусов, на вертикали рисунок направь вверх.',
    'Рисунок на травертине rotationDeg = 90. На столешницах вдоль длинной стороны.',
    'У дуба прожилки на всех вертикальных деталях вверх. На столешнице вдоль длинной стороны.',
    'Прожилки мрамора направь вертикально.',
    'На детали l1-window/door-0 прожилки травертина вертикально.',
    'Выбери ID counter-top. Рисунок на горизонтальных деталях вдоль длинной стороны.',
    'На выбранной плите прожилки травертина направь вертикально.',
    'Подними вертикальную панель выше, выровняй столешницы вдоль длинной стороны.',
  ])('оставляет точную или чужую операцию по фразе «%s»', text =>
    expect(kitchenStoneDirection(text)).toBeUndefined());

  it('подбирает панели по повёрнутой нормали и сохраняет карту, масштаб, цвет и форму', () => {
    const source = fixture(), before = compileScene(source);
    const result = alignKitchenStoneDirection(source, kitchenStoneDirection(request)!);
    const after = compileScene(result.spec);
    expect(result).toMatchObject({ changed: 2, matched: 3 });
    expect(result.spec.objectEdits?.slice(0, source.objectEdits!.length)).toEqual(source.objectEdits);
    expect(after.panels.map(({ materialId: _, ...panel }) => panel)).toEqual(before.panels.map(({ materialId: _, ...panel }) => panel));
    expect(finish(after, 'cladding')).toMatchObject({ color: '#ad8b74', texture: { image, scaleMm: 860, rotationDeg: 0 } });
    expect(finish(after, 'counter')).toMatchObject({ color: '#cbbba6', texture: { image, scaleMm: 970, rotationDeg: 0 } });
    for (const id of ['tilted', 'mixed', 'oak', 'sill']) expect(finish(after, id)).toEqual(finish(before, id));
    expect(alignKitchenStoneDirection(result.spec, kitchenStoneDirection(request)!)).toEqual({ spec: result.spec, changed: 0, matched: 3 });

    const cross = alignKitchenStoneDirection(result.spec, { vertical: 'across', horizontal: 'across' });
    expect(cross).toMatchObject({ changed: 3, matched: 3 });
    for (const id of ['cladding', 'counter', 'sill']) expect(finish(compileScene(cross.spec), id).texture?.rotationDeg).toBe(90);
  });

  it('сохраняет оригинал при отсутствии материала подходящей ориентации', () => {
    const source = webSpecSchema.parse({ version: 1, name: 'Дуб', panels: [
      { id: 'oak', name: 'Дубовая фасадная плита', plane: 'xy', uSize: 500, vSize: 600, thickness: 20, materialId: 'front-oak-veneer-19' },
    ] });
    expect(alignKitchenStoneDirection(source, { vertical: 'up' })).toEqual({ spec: source, changed: 0, matched: 0 });
  });

  it('использует карту из библиотеки и ориентирует UV по мировой вертикали и длинному ребру после поворота', () => {
    const { spec } = alignKitchenStoneDirection(fixture(), { vertical: 'up', horizontal: 'along' });
    const { glb } = compileWebModel(spec);
    const jsonEnd = 20 + glb.readUInt32LE(12);
    const doc = JSON.parse(glb.toString('utf8', 20, jsonEnd));
    const bin = glb.subarray(jsonEnd + 8);
    const asset = doc.images.find((entry: { name: string }) => entry.name === image);
    const imageView = doc.bufferViews[asset.bufferView];
    expect(bin.subarray(imageView.byteOffset, imageView.byteOffset + imageView.byteLength)).toEqual(getTextureAsset(image)!.bytes);

    function checkUv(part: string, normalAxis: number, veinAxis: number, tile: number) {
      const node = doc.nodes.find((entry: { extras?: { partId?: string } }) => entry.extras?.partId === target(part).id);
      const primitive = doc.meshes[node.mesh].primitives[0];
      function read(attribute: string, dimension: number): number[][] {
        const accessor = doc.accessors[primitive.attributes[attribute]], view = doc.bufferViews[accessor.bufferView];
        const offset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
        return Array.from({ length: accessor.count }, (_, i) =>
          Array.from({ length: dimension }, (_, d) => bin.readFloatLE(offset + (i * dimension + d) * 4)));
      }
      const normals = read('NORMAL', 3), positions = read('POSITION', 3), uv = read('TEXCOORD_0', 2);
      const face = normals.flatMap((normal, i) => normal[normalAxis] > 0.99 ? [i] : []);
      expect(face).toHaveLength(6);
      const first = face[0];
      expect(new Set(face.map(i => positions[i][veinAxis])).size).toBeGreaterThan(1);
      for (const i of face) expect(Math.abs(uv[i][1] - uv[first][1]))
        .toBeCloseTo(Math.abs(positions[i][veinAxis] - positions[first][veinAxis]) * 1000 / tile, 6);
    }
    checkUv('cladding', 0, 1, 860);
    checkUv('counter', 1, 2, 970);
  });
});
