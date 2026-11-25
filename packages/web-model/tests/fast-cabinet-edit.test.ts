import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { applyFastCabinetEdit } from '../src/fast-cabinet-edit.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { WebTurnInput } from '../src/planner.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema, type WebSpec } from '../src/spec.js';
import { buildStorageComposition } from '../src/storage-composition.js';

const { editPrompt } = createRequire(import.meta.url)('../../../scripts/acceptance/fixtures.mjs') as { editPrompt: string };
const basic = { id: 'cabinet', name: 'Шкаф с двумя дверцами', width: 600, height: 720, depth: 400,
  boardMaterial: 'board-white', frontMaterial: 'front-sage', doors: 2, shelves: 1 };
const archived = () => webSpecSchema.parse({ version: 1, name: 'Редакция шкафа',
  modules: [{ ...basic, fittingsSchedule: { joinery: true, hinges: true } }] });
const input = (text: string, current: WebSpec | null = archived()): WebTurnInput => ({ text, current, images: [], history: [] });

function freeCabinet(shelfY = 352, pull = false) {
  return buildStorageComposition({ name: 'Шкаф из независимых деталей', blocks: [{
    id: 'wardrobe', name: 'Шкаф распашной', width: 600, height: 720, depth: 400, bays: [{
      id: 'bay', name: 'Отсек', width: 600, zones: [{ id: 'main', name: 'Отделение', height: 720, shelves: [shelfY],
        front: { kind: 'doors', count: 2, materialId: 'front-graphite', ...(pull && { pull: { kind: 'bar', length: 180 } }) } }],
    }],
  }] }).spec;
}

function proposal(request: WebTurnInput) {
  const result = applyFastCabinetEdit(request);
  if (!result || result.kind !== 'propose') throw new Error('Ожидалась локальная редакция корпуса.');
  return { ...result, scene: compileScene(result.spec) };
}

describe('Локальные параметрические правки шкафа', () => {
  it('за один пересчёт выполняет фактический запрос 600→800 мм и добавляет вторую полку', () => {
    const original = archived(), snapshot = JSON.stringify(original);
    const { spec, scene, text } = proposal(input(editPrompt, original));
    expect(spec.modules[0]).toMatchObject({ width: 800, height: 720, depth: 400, shelves: 2, doors: 2,
      boardMaterial: 'board-white', frontMaterial: 'front-sage', name: basic.name });
    expect(spec.modules[0].fittingsSchedule).toBeUndefined();
    expect(scene.bounds.max).toEqual([800, 720, 400]);
    expect(scene.panels.filter(part => part.role === 'shelf')).toHaveLength(2);
    expect(scene.panels.filter(part => part.role === 'front').map(part => part.materialId)).toEqual(['front-sage', 'front-sage']);
    expect(text).toContain('800 мм');
    expect(text).toContain('Полок — 2');
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it('проверяет исходный размер, единицы и оси повернутого корпуса', () => {
    const prior = webSpecSchema.parse({ version: 1, name: 'Поворот', modules: [{ ...basic, yaw: 90, x: 200, y: 30, z: 1400 }] });
    const { spec, scene } = proposal(input('Измени ширину с 60 см до 80 см, глубину до 45 см и высоту до 75 см.', prior));
    expect(spec.modules[0]).toMatchObject({ width: 800, height: 750, depth: 450, x: 200, y: 30, z: 1400, yaw: 90, shelves: 1 });
    expect(scene.bounds.max.map((mm, axis) => mm - scene.bounds.min[axis])).toEqual([450, 750, 800]);
    expect(applyFastCabinetEdit(input('Измени ширину с 50 см до 80 см.', prior))).toBeUndefined();
  });

  it('редактирует параметрический корпус из нового компилятора с реальными створками', () => {
    const generated = compileFastCasework({ brief: 'Ширина 600, высота 720 и глубина 400 мм.', layout: {
      visualImage: 1, sources: [{ image: 1, role: 'drawing' }], accessories: [], inventory: { shelves: 1 },
      blocks: [{ id: 'standard', kind: 'cabinet', bbox: [90, 100, 810, 890],
        dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
        faces: [{ kind: 'door', bbox: [90, 100, 810, 890], count: 2, repeat: 'x' }] }],
    } });
    expect(generated.spec.panels).toEqual([]);
    const { spec, scene } = proposal(input(editPrompt, generated.spec));
    expect(spec.modules[0]).toMatchObject({ width: 800, shelves: 2, doors: 2 });
    expect(scene.panels.filter(part => part.role === 'front').map(part => part.max[0] - part.min[0])).toEqual([396, 396]);
    expect(scene.panels.filter(part => part.role === 'shelf')).toHaveLength(2);
  });

  it('пересчитывает отдельные фасады и общие полки, сохраняя группы, зазоры и оси открывания', () => {
    const original = freeCabinet(), raw = JSON.stringify(original), previousScene = compileScene(original);
    expect(original.modules[0]).toMatchObject({ doors: 0, shelves: 0, frontClearance: 18 });
    const edited = proposal(input(editPrompt, original));
    expect(edited.scene.bounds.max).toEqual([800, 720, 400]);
    expect(edited.spec.groups).toEqual(original.groups);
    const leaves = edited.scene.panels.filter(part => part.role === 'front').sort((a, b) => a.min[0] - b.min[0]);
    expect(leaves.map(part => [part.min[0], part.max[0], part.materialId])).toEqual([[2, 398, 'front-graphite'], [402, 798, 'front-graphite']]);
    expect(leaves.map(part => part.id)).toEqual(previousScene.panels.filter(part => part.role === 'front').map(part => part.id));
    expect(edited.scene.motions!.map(motion => [motion.id, motion.tracks[0].type === 'hinge' ? motion.tracks[0].pivot : null])).toEqual(
      previousScene.motions!.map((motion, index) => [motion.id, [index ? 798 : 2, 2, 0]]));
    const shelves = edited.scene.panels.filter(part => part.role === 'shelf');
    expect(shelves.map(part => [part.min[0], part.max[0], part.min[2], part.max[2]])).toEqual([[16, 784, 21, 397], [16, 784, 21, 397]]);
    expect(shelves[0].min[1]).toBeCloseTo(234.666667, 5);
    expect(shelves[1].min[1]).toBeCloseTo(469.333333, 5);
    expect(shelves.map(part => part.id)).toContain(previousScene.panels.find(part => part.role === 'shelf')?.id);
    expect(edited.text).toContain('Полки распределены равномерно.');
    expect(JSON.stringify(original)).toBe(raw);
  });

  it('оставляет заданную отметку отдельной полки при изменении ширины и глубины', () => {
    const original = freeCabinet(250);
    const { scene } = proposal(input('Увеличь ширину до 760 мм и глубину до 410 мм.', original));
    expect(scene.panels.find(part => part.role === 'shelf')).toMatchObject({ min: [16, 250, 21], max: [744, 266, 407] });
    expect(applyFastCabinetEdit(input('Добавь ещё одну общую полку.', original))).toBeUndefined();
    expect(applyFastCabinetEdit(input(editPrompt, freeCabinet(352, true)))).toBeUndefined();
  });

  it('применяет относительный размер только к названному свободно стоящему корпусу', () => {
    const original = webSpecSchema.parse({ version: 1, name: 'Два корпуса', modules: [basic,
      { ...basic, id: 'neighbor', name: 'Соседний шкаф', x: 1300, frontMaterial: 'front-ivory' }] });
    const previous = compileScene(original);
    const { spec, scene } = proposal(input('Уменьши глубину корпуса cabinet на 5 см.', original));
    expect(spec.modules[0]).toMatchObject({ width: 600, depth: 350, shelves: 1 });
    expect(spec.modules[1]).toEqual(original.modules[1]);
    expect(scene.panels.filter(panel => panel.moduleId === 'neighbor')).toEqual(previous.panels.filter(panel => panel.moduleId === 'neighbor'));
    expect(applyFastCabinetEdit(input('Уменьши глубину на 5 см.', original))).toBeUndefined();
  });

  it('проверяет геометрию после удаления полки и возвращает ответ для уже заданного размера', () => {
    const { spec, scene } = proposal(input('Убери одну общую полку. Материалы и дверцы сохрани.'));
    expect(spec.modules[0].shelves).toBe(0);
    expect(scene.panels.filter(panel => panel.role === 'shelf')).toHaveLength(0);
    expect(applyFastCabinetEdit(input('Ширина корпуса 600 мм.'))).toMatchObject({ kind: 'answer', text: 'Ширина — 600 мм.' });
  });

  it.each([
    'Увеличь ширину до 800 мм и поставь подсветку.',
    'Ширина корпуса 800 мм, полка сверху и рейки на стене.',
    'Увеличь ширину до 800 мм. Удали ручки.',
    'Увеличь ширину до 800 мм. Ширину сохрани.',
    'Увеличь ширину до 800 мм. Ширина 750 мм.',
    'Добавь полку. Добавь полку.',
    'Увеличь ширину до 80 мм и добавь ещё одну полку.',
    'Зачем менять ширину на 800 мм?',
    'Ширина корпуса 800 мм?',
  ])('оставляет неподдержанную или противоречивую просьбу целиком обычному маршруту (%s)', text => {
    const original = archived(), snapshot = JSON.stringify(original);
    expect(applyFastCabinetEdit(input(text, original))).toBeUndefined();
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it('передаёт обычному маршруту новую картинку и отдельные панели составного корпуса', () => {
    const attached = input('Увеличь ширину до 800 мм.');
    attached.images.push({ mimeType: 'image/png', data: '', source: 'current' });
    expect(applyFastCabinetEdit(attached)).toBeUndefined();
    const expanded = buildStorageComposition({ name: 'Составной шкаф', blocks: [{
      id: 'custom', name: 'Корпус', width: 600, height: 720, depth: 400, bays: [{ id: 'bay', name: 'Отсек', width: 600,
        zones: [{ id: 'zone', name: 'Внутренняя секция', height: 720, shelves: 1 }] }],
    }] }).spec;
    expect(applyFastCabinetEdit(input('Увеличь ширину до 800 мм и добавь вторую полку.', expanded))).toBeUndefined();
  });
});
