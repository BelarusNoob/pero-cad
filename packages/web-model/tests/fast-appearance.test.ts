import sharp from 'sharp';
import { expect, it } from 'vitest';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { DimensionedView } from '../src/fast-drawing.js';
import type { SourceNote } from '../src/reference-context.js';

const example: FastPerception = {
  visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [],
  blocks: [{ id: 'cabinet', kind: 'cabinet', bbox: [0, 0, 1000, 1000], faces: [
    { kind: 'mirror', bbox: [0, 0, 249, 999] }, { kind: 'door', bbox: [250, 0, 499, 999] },
    { kind: 'door', bbox: [500, 0, 749, 999] }, { kind: 'door', bbox: [750, 0, 999, 999] },
  ] }],
};
const note: SourceNote = { image: 2, role: 'specification', subject: 'Фасады',
  requirements: ['2 зеркальные двери с торцевыми ручками'], layout: [], measured: [], uncertainty: [], transcribed: true };

async function fronts(colors: string[]) {
  const strips = await Promise.all(colors.map(async (background, i) => ({
    left: i * 75, top: 0, input: await sharp({ create: { width: 75, height: 200, channels: 3, background } }).png().toBuffer(),
  })));
  return sharp({ create: { width: 300, height: 200, channels: 3, background: '#fff' } }).composite(strips).png().toBuffer();
}

it('сопоставляет соседнюю дверцу по отделке и количеству зеркал из карточки', async () => {
  const image = await fronts(['#8e958a', '#8f978a', '#bc8c53', '#bd8c51']);
  const result = await refineFacadeLayout(example, image, [], [note]);
  expect(result.blocks[0].faces.map(face => face.kind)).toEqual(['mirror', 'mirror', 'door', 'door']);
  expect(example.blocks[0].faces[1].kind).toBe('door');
});

it('сохраняет исходную разметку, если покрытие не различается или счёт не задан', async () => {
  const image = await fronts(['#8e958a', '#8e958a', '#8e958a', '#8e958a']);
  for (const source of [[note], []]) {
    const result = await refineFacadeLayout(example, image, [], source);
    expect(result.blocks[0].faces.filter(face => face.kind === 'mirror')).toHaveLength(1);
  }
});

const reflectiveDoorImage = { width: 580, height: 360 };
const standingMirror = [20, 72, 100, 245] as const;
const tallLeaves = [129, 235, 341, 447].map(left => [left, 34, left + 102, 330] as const);
const forLayout = (box: readonly number[]) => box.map((value, i) => Math.round(value * 1000 /
  (i % 2 ? reflectiveDoorImage.height : reflectiveDoorImage.width))) as [number, number, number, number];

function reflectiveLayout(): FastPerception {
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [
    { id: 'panel', kind: 'composition', name: 'Отдельная панель', bbox: forLayout([8, 45, 116, 293]),
      faces: [{ kind: 'open', bbox: forLayout([8, 45, 116, 293]) }] },
    { id: 'closet', kind: 'cabinet', name: 'Шкаф прихожей', bbox: forLayout([129, 34, 549, 330]),
      faces: tallLeaves.map(bbox => ({ kind: 'door', surface: 'front', bbox: forLayout(bbox) })) },
  ], accessories: [{ id: 'witness', parentId: 'panel', kind: 'mirror', bbox: forLayout(standingMirror) }] };
}

async function reflections(shiftLast = 0) {
  const { width, height } = reflectiveDoorImage, data = Buffer.alloc(width * height * 3, 152);
  function fill([left, top, right, bottom]: readonly number[], mode: 'mirror' | 'reference' | 'paint' | 'wood', shift = 0) {
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
      const reference = mode === 'reference';
      const start = reference ? 209 : 228 + shift, end = start + (reference ? 9 : 13);
      const base = Math.round((reference ? 136 : 110) + (y - top) * .23);
      const sky = mode === 'mirror' && y < top + 39 ? 28 : 0;
      const strip = mode !== 'wood' && y >= start && y < end;
      const lightness = mode === 'wood' ? 164 : base + sky + (strip ? 15 : y >= end ? -13 : 0);
      const colors = mode === 'wood' ? [195, 164, 127] : strip ? [lightness + 4, lightness, lightness - 10] :
        [lightness + 9, lightness, lightness - 15];
      data.set(colors, (y * width + x) * 3);
    }
  }
  fill(standingMirror, 'reference');
  fill(tallLeaves[0], 'mirror');
  fill(tallLeaves[1], 'paint');
  fill(tallLeaves[2], 'wood');
  fill(tallLeaves[3], 'mirror', shiftLast);
  return sharp(data, { raw: { width, height, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
}

it('находит разнесённые зеркальные двери по общему отражению и сохраняет похожую по цвету матовую створку', async () => {
  const layout = reflectiveLayout();
  const result = await refineFacadeLayout(layout, await reflections(), [], [note]);
  expect(result.blocks[1].faces.map(face => face.kind)).toEqual(['mirror', 'door', 'door', 'mirror']);
  expect(result.accessories.filter(item => item.kind === 'mirror')).toHaveLength(1);
  expect(layout.blocks[1].faces.every(face => face.kind === 'door')).toBe(true);
});

it('не использует одну окраску, несовпадающие отражения или неподтверждённое количество', async () => {
  const image = await reflections();
  const noWitness = reflectiveLayout(); noWitness.accessories = [];
  const repeatedDoor = reflectiveLayout(); repeatedDoor.accessories[0].bbox = forLayout(tallLeaves[0]);
  const anotherView = reflectiveLayout(); anotherView.sources[0].role = 'drawing';
  const separate = reflectiveLayout();
  const one = { ...note, requirements: ['Одна зеркальная дверь'] };
  const cases = ['без отдельного зеркала', 'самоповтор фасада', 'чертёж', 'разные отражения', 'подписан только один',
    'непрочитанная карточка', 'задано непрозрачное покрытие'];
  for (const [i, checked] of (await Promise.all([
    refineFacadeLayout(noWitness, image, [], [note]),
    refineFacadeLayout(repeatedDoor, image, [], [note]),
    refineFacadeLayout(anotherView, image, [], [note]),
    refineFacadeLayout(separate, await reflections(32), [], [note]),
    refineFacadeLayout(separate, image, [], [one]),
    refineFacadeLayout(separate, image, [], [{ ...note, transcribed: false }]),
    refineFacadeLayout(separate, image, [], [note], 'Все дверцы: МДФ 18 мм, матовая эмаль.'),
  ])).entries()) expect(checked.blocks[1].faces.every(face => face.kind === 'door'), cases[i]).toBe(true);
});

it('отличает рамку одной повторяющейся створки от рамки всей группы по швам и размерному виду', async () => {
  const raster = await fronts(['#ae914d', '#749fba', '#af914d', '#749fbb']);
  const view: DimensionedView = {
    widthMm: 1800, heightMm: 1200, imageSize: { width: 300, height: 200 }, mmPerPixel: 6,
    bounds: { left: 0, top: 0, right: 300, bottom: 200 }, profile: { aspect: 1.5, steps: [] },
    columns: [0, 1, 2, 3].map(i => ({ leftMm: i*450+8, rightMm: (i+1)*450-8, bottomMm: 0, topMm: 1200,
      clearWidthMm: 434, clearWidthSource: 'label', shelfLevelsMm: [], shelves: [] })),
    shells: [], measurements: [], unresolved: [],
  };
  for (const right of [250, 1000]) {
    const drawing = structuredClone(example);
    drawing.blocks[0].faces = [{ kind: 'door', bbox: [0, 0, right, 1000], count: 4, repeat: 'x' }];
    const actual = await refineFacadeLayout(drawing, raster, [view], []);
    expect(actual.blocks[0].faces[0]).toMatchObject({ count: 4, bbox: [0, 0, 1000, 1000] });
  }
});

it('привязывает размеченную рядом с краем полку к видимой основе по её подписанной ширине', async () => {
  const strip = await sharp({ create: { width: 216, height: 5, channels: 3, background: '#e8e8e0' } }).png().toBuffer();
  const image = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#6a6058' } })
    .composite([{ left: 50, top: 50, input: strip }]).png().toBuffer();
  const layout = structuredClone(example);
  layout.accessories = [
    { id: 'backing', kind: 'slats', parentId: 'cabinet', bbox: [150,0,900,800] },
    { id: 'board', kind: 'shelf', parentId: 'cabinet', bbox: [175,235,913,280] },
  ];
  const view: DimensionedView = { widthMm: 1000, heightMm: 1000, bounds: { left: 0, top: 0, right: 300, bottom: 200 },
    imageSize: { width: 300, height: 200 }, mmPerPixel: 3.33, profile: { aspect: 1, steps: [] },
    shells: [], columns: [], measurements: [], unresolved: [] };
  const out = await refineFacadeLayout(layout,image,[view],[{...note, requirements: ['Реечная панель и полка 720 × 200 × 25 мм.']}]);
  const shelf = out.accessories.find(a => a.kind === 'shelf')!;
  expect(shelf.parentId).toBe('backing');
  expect(shelf.bbox[0]).toBeGreaterThan(150);
  expect(shelf.bbox[2]).toBeLessThan(900);
  expect(shelf.bbox[2]-shelf.bbox[0]).toBeCloseTo(720,-1);
});
