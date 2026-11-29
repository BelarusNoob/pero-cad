import { describe, expect, it } from 'vitest';
import { compileScene } from '../src/scene.js';
import { demoWebSpec } from '../src/spec.js';
import { applyPartDecor } from '../src/part-appearance-edit.js';
import { sceneEditSchema } from '../src/scene-edits-schema.js';

const spec = demoWebSpec();
const scene = compileScene(spec);
const panel = scene.panels[0];

describe('Замена декора выбранных деталей', () => {
  it('назначает декор фасада детали, сохраняя закупочный базовый материал', () => {
    const result = applyPartDecor(spec, { partIds: [panel.id], decorId: 'facade-egger-h1113' });
    expect(result.kind).toBe('propose');
    expect(result.execution).toBe('local-parameters');
    expect(result.text).toContain('Дуб Канзас коричневый H1113');
    const after = compileScene(result.spec);
    const updated = after.panels.find(({ id }) => id === panel.id)!;
    expect(updated.materialId).not.toBe(panel.materialId);
    const material = after.materials.find(({ id }) => id === updated.materialId)!;
    expect(material.texture).toEqual({ image: 'facade-egger-h1113', rotationDeg: 90, scaleMm: 1000, scaleMmY: 582.3 });
    expect(material.baseMaterialId).toBe(panel.materialId);
    // Исходный материал остаётся в сцене, остальные детали не затронуты.
    expect(after.materials.some(({ id }) => id === panel.materialId)).toBe(true);
    for (const other of after.panels.filter(({ id }) => id !== panel.id)) {
      expect(other.materialId).toBe(scene.panels.find(({ id }) => id === other.id)?.materialId);
    }
    // Идентификатор варианта отделки стабилен (деривация по базовому материалу, цвету и текстуре).
    const repeat = applyPartDecor(spec, { partIds: [panel.id], decorId: 'facade-egger-h1113' });
    expect(compileScene(repeat.spec).panels.find(({ id }) => id === panel.id)?.materialId).toBe(updated.materialId);
  });

  it('снимает декор и возвращает деталь к цвету базового материала', () => {
    const applied = applyPartDecor(spec, { partIds: [panel.id], decorId: 'facade-egger-h1113' });
    const removed = applyPartDecor(applied.spec, { partIds: [panel.id], decorId: null });
    const after = compileScene(removed.spec);
    const updated = after.panels.find(({ id }) => id === panel.id)!;
    const material = after.materials.find(({ id }) => id === updated.materialId)!;
    expect(material.texture?.image).toBe('none');
    expect(material.baseMaterialId).toBe(panel.materialId);
    expect(material.color.toLowerCase()).toBe(after.materials.find(({ id }) => id === panel.materialId)!.color.toLowerCase());
  });

  it('принимает несколько деталей одной операцией', () => {
    const ids = scene.panels.slice(0, 2).map(({ id }) => id);
    const result = applyPartDecor(spec, { partIds: ids, decorId: 'facade-egger-h1113' });
    const after = compileScene(result.spec);
    for (const id of ids) {
      const updated = after.panels.find(({ id: panelId }) => panelId === id)!;
      expect(after.materials.find(({ id: materialId }) => materialId === updated.materialId)?.texture?.image).toBe('facade-egger-h1113');
    }
    // Обе детали на одном базовом материале получают один производный материал.
    const [first, second] = ids.map(id => after.panels.find(({ id: panelId }) => panelId === id)!.materialId);
    const baseFirst = scene.panels.find(({ id }) => id === ids[0])!.materialId;
    const baseSecond = scene.panels.find(({ id }) => id === ids[1])!.materialId;
    expect(first === second).toBe(baseFirst === baseSecond);
  });

  it('падает с понятной ошибкой на неизвестном декоре, детали и пустом списке', () => {
    expect(() => applyPartDecor(spec, { partIds: [panel.id], decorId: 'facade-nope-000' })).toThrow(/Декор не найден/);
    expect(() => applyPartDecor(spec, { partIds: ['нет-такой-детали'], decorId: 'facade-egger-h1113' })).toThrow(/не найдены/);
    expect(() => applyPartDecor(spec, { partIds: [], decorId: 'facade-egger-h1113' })).toThrow(/Укажите детали/);
    expect(() => applyPartDecor(undefined as never, { partIds: [panel.id], decorId: null })).toThrow(/Исходная редакция/);
  });

  it('не меняет состав, геометрию и движение деталей', () => {
    const ids = scene.panels.slice(0, 64).map(({ id }) => id);
    const result = applyPartDecor(spec, { partIds: ids, decorId: 'facade-egger-h1113' });
    const after = compileScene(result.spec);
    expect(after.panels).toHaveLength(scene.panels.length);
    expect(after.motions).toEqual(scene.motions);
  });
});

describe('Схема и GLB-проекция текстуры по двум осям', () => {
  it('принимает масштаб по двум осям в редакции setAppearance', () => {
    sceneEditSchema.parse({
      action: 'setAppearance', target: { kind: 'part', id: 'front/panel' },
      texture: { image: 'facade-egger-h1113', rotationDeg: 90, scaleMm: 1000, scaleMmY: 582.3 },
    });
    expect(() => sceneEditSchema.parse({
      action: 'setAppearance', target: { kind: 'part', id: 'front/panel' }, texture: { image: 'x', scaleMmY: 0 },
    })).toThrow();
  });

  it('встраивает текстуру декора в GLB выбранной детали', { timeout: 60_000 }, async () => {
    const { compileWebModel, webSpecSchema } = await import('../src/index.js');
    const { glb } = compileWebModel(webSpecSchema.parse({
      version: 1,
      name: 'Фасад с декором',
      panels: [{ id: 'front', name: 'Фасад', plane: 'xz', uSize: 500, vSize: 720, thickness: 18, materialId: 'board-oak' }],
      objectEdits: [
        { action: 'setAppearance', target: { kind: 'part', id: 'front/panel' },
          texture: { image: 'facade-egger-h1113', rotationDeg: 90, scaleMm: 1000, scaleMmY: 582.3 } },
      ],
    }));
    const end = 20 + glb.readUInt32LE(12);
    const doc = JSON.parse(glb.toString('utf8', 20, end));
    const node = doc.nodes.find((n: { extras?: { partId?: string } }) => n.extras?.partId === 'front/panel');
    const material = doc.materials[doc.meshes[node.mesh].primitives[0].material];
    expect(material.extras.materialId).toMatch(/^appearance-/);
    expect(material.pbrMetallicRoughness.baseColorTexture?.index).toBeGreaterThanOrEqual(0);
    const image = doc.images[material.pbrMetallicRoughness.baseColorTexture.index];
    expect(image.mimeType).toBe('image/jpeg');
    // Текстура декора реально присутствует в бинарном чанке GLB.
    const binStart = end + 8;
    const binLength = glb.readUInt32LE(binStart - 4);
    expect(binLength).toBeGreaterThan(100_000);
  });

  it('проекция GLB использует отдельный шаг по вертикали', { timeout: 60_000 }, async () => {
    const { compileWebModel, webSpecSchema } = await import('../src/index.js');
    const base = {
      version: 1,
      name: 'Фасад с анизотропной текстурой',
      panels: [{
        id: 'front', name: 'Фасад', plane: 'xz', uSize: 400, vSize: 400,
        thickness: 18, materialId: 'board-oak',
      }],
    };
    const square = compileWebModel(webSpecSchema.parse({ ...base, objectEdits: [
      { action: 'setAppearance', target: { kind: 'part', id: 'front/panel' }, texture: { image: 'pale-oak-grain', scaleMm: 700 } },
    ] }));
    const stretched = compileWebModel(webSpecSchema.parse({ ...base, objectEdits: [
      { action: 'setAppearance', target: { kind: 'part', id: 'front/panel' }, texture: { image: 'pale-oak-grain', scaleMm: 700, scaleMmY: 350 } },
    ] }));
    const json = (glb: Buffer) => JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
    const uvBounds = (glb: Buffer, doc: { accessors: { bufferView: number; byteOffset?: number; count: number }[]; bufferViews: { byteOffset?: number }[]; meshes: { primitives: { attributes: Record<string, number> }[] }[]; nodes: { mesh?: number; extras?: { partId?: string } }[] }) => {
      const node = doc.nodes.find(({ extras }) => extras?.partId === 'front/panel')!;
      const accessor = doc.accessors[doc.meshes[node.mesh!].primitives[0].attributes.TEXCOORD_0];
      const view = doc.bufferViews[accessor.bufferView];
      const start = 20 + glb.readUInt32LE(12) + 8 + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
      const bytes = glb.subarray(start, start + accessor.count * 8);
      const values = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
      let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
      for (let index = 0; index < values.length; index += 2) {
        minU = Math.min(minU, values[index]); maxU = Math.max(maxU, values[index]);
        minV = Math.min(minV, values[index + 1]); maxV = Math.max(maxV, values[index + 1]);
      }
      return { u: maxU - minU, v: maxV - minV };
    };
    const plain = uvBounds(square.glb, json(square.glb));
    const anisotropic = uvBounds(stretched.glb, json(stretched.glb));
    expect(anisotropic.u / plain.u).toBeCloseTo(1, 1);
    expect(anisotropic.v / plain.v).toBeCloseTo(2, 1);
  });
});
