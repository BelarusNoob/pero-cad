import { expect, it } from 'vitest';
import { applyConstructionInstructions, visiblePlinthJoint } from '../src/construction-evidence.js';
import { estimatePhotoFloorBand, photoMountingQuestion, refinePhotographicMounting } from '../src/fast-appearance-mount.js';
import { resolvePhotoMount } from '../src/fast-casework-niche-mount.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { fastPerceptionSchema, fastPixelAnnotationSchema, type FastPerception } from '../src/fast-perception.js';
import { compileScene } from '../src/scene.js';

const width = 560, height = 640;
const normal = (left: number, top: number, right: number, bottom: number): [number, number, number, number] =>
  [Math.round(left * 1000 / width), Math.round(top * 1000 / height), Math.round(right * 1000 / width), Math.round(bottom * 1000 / height)];

function markout(): FastPerception {
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [], blocks: [{ id: 'test', kind: 'cabinet',
    bbox: normal(67, 43, 492, 515), dimensions: { widthMm: 1250, heightMm: 2340, depthMm: 480 },
    faces: [{ kind: 'door', bbox: normal(67, 43, 278, 516) }, { kind: 'door', bbox: normal(278, 43, 492, 515) }],
    mounting: { support: 'unknown' },
  }] };
}

function photo(kind: 'two-lines' | 'single-line' | 'shadow' | 'unsteady') {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const inside = x >= 67 && x <= 492;
    const floor = kind === 'unsteady' ? (x < 278 ? 538 : 560) : 538;
    const color = !inside ? [190, 182, 171] : y >= 43 && y < 515 ? (x < 278 ? [198, 185, 168] : [182, 152, 129]) :
      y < floor || kind === 'single-line' ? [153, 108, 66] : kind === 'shadow' ? [85, 60, 37] : [101, 115, 120];
    const shoes = kind === 'two-lines' && x >= 160 && x < 196 && y >= 527 && y < 549;
    data.set(shoes ? [24, 22, 20] : color, (y * width + x) * 3);
  }
  return { width, height, data };
}

it('сохраняет общую нижнюю отметку при локальном перекрытии и оставляет способ опоры открытым', () => {
  const input = markout(), layout = structuredClone(input);
  refinePhotographicMounting(layout, input, photo('two-lines'));
  const [block] = layout.blocks;
  expect(block.mounting?.support).toBe('unknown');
  expect(block.mounting?.gap).toBeUndefined();
  expect(block.mounting?.floorBand).toBeDefined();
  expect(block.mounting!.floorBand![1] * height / 1000).toBeCloseTo(515, -1);
  expect(block.mounting!.floorBand![3] * height / 1000).toBeCloseTo(538, -1);
  expect(input.blocks[0].mounting?.floorBand).toBeUndefined();
  expect(fastPerceptionSchema.parse(layout).blocks[0].mounting).toEqual(block.mounting);
  expect(fastPixelAnnotationSchema.safeParse(layout).success).toBe(false);
  const estimate = estimatePhotoFloorBand(block, 2340)!;
  expect(estimate).toBeGreaterThan(100);
  expect(estimate).toBeLessThan(130);
  expect(photoMountingQuestion(layout)).toContain(estimate + ' мм');
  expect(photoMountingQuestion(layout)).toContain('заглублённом цоколе');

  const brief = 'Габариты изделия 1250 × 2340 × 480 мм.';
  const open = compileFastCasework({ layout, brief });
  expect(compileScene(open.spec).bounds.min[1]).toBe(estimate);
  expect(open.spec.modules.every(module => !module.hanging && module.plinth === 0)).toBe(true);

  const confirmed = applyConstructionInstructions(layout, 'Шкаф подвесной.');
  expect(confirmed.blocks[0].mounting?.floorBand).toEqual(block.mounting?.floorBand);
  expect(photoMountingQuestion(confirmed)).toBeUndefined();
  expect(resolvePhotoMount(confirmed.blocks[0], 2340, ['Шкаф подвесной.'], true, new Set()).mounting)
    .toMatchObject({ support: 'wall', elevation: estimate, source: 'assumed' });
  expect(resolvePhotoMount(confirmed.blocks[0], 2340, ['Шкаф подвесной. Зазор под шкафом 142 мм.'], true, new Set()).mounting)
    .toMatchObject({ support: 'wall', elevation: 142, source: 'user' });
});

it.each(['single-line', 'shadow', 'unsteady'] as const)('не выводит высоту из неоднозначной нижней области: %s', kind => {
  const input = markout(), layout = structuredClone(input);
  refinePhotographicMounting(layout, input, photo(kind));
  expect(layout.blocks[0].mounting?.floorBand).toBeUndefined();
  expect(photoMountingQuestion(layout)).toBeUndefined();
});

it.each(['plinth', 'legs', 'floor'] as const)('сохраняет подтверждённую опору: %s', support => {
  const input = markout();
  input.blocks[0].mounting = { support, evidence: 'brief' };
  const layout = structuredClone(input);
  refinePhotographicMounting(layout, input, photo('two-lines'));
  expect(layout.blocks[0].mounting).toEqual(input.blocks[0].mounting);
  expect(photoMountingQuestion(layout)).toBeUndefined();
});

it('признаёт стык самой цокольной детали с корпусом или полом', () => {
  for (const basis of ['Виден стык цоколя с боковиной корпуса.', 'Торец цокольной планки вплотную упирается в дно.',
    'Виден передний цоколь, который опирается на пол.', 'Боковая обратка цоколя соединяется с боковиной.']) {
    expect(visiblePlinthJoint(basis), basis).toBe(true);
  }
  for (const basis of ['Нижний торец корпуса читается полосой по полу', 'Виден отдельный торец цоколя.',
    'Виден торец цоколя, а боковина корпуса упирается в пол.', 'Стык цоколя с боковиной не читается.',
    'Цоколь, вероятно, опирается на пол.', 'Верхний торец цоколя примыкает к полосе на стене.']) {
    expect(visiblePlinthJoint(basis), basis).toBe(false);
  }
});

it('находит две границы по фасадам при лишней полосе стены в общей рамке', () => {
  const initial = markout();
  initial.blocks[0].mounting = { support: 'plinth', basis: 'Нижний торец корпуса читается полосой по полу' };
  const canonical = structuredClone(initial);
  const broad = structuredClone(initial);
  broad.blocks[0].bbox = normal(54, 43, 550, 518);
  const recalculated = structuredClone(broad), raster = photo('two-lines');
  refinePhotographicMounting(recalculated, broad, raster);
  refinePhotographicMounting(canonical, initial, raster);
  expect(recalculated.blocks[0].mounting?.support).toBe('unknown');
  expect(recalculated.blocks[0].mounting?.floorBand).toEqual(canonical.blocks[0].mounting?.floorBand);
  expect(recalculated.blocks[0].mounting?.floorBand).toBeDefined();
  expect(photoMountingQuestion(recalculated)).toContain('заглублённом цоколе');
  expect(initial.blocks[0].mounting?.support).toBe('plinth');
  expect(resolvePhotoMount(initial.blocks[0], 2340, [], true, new Set()).inferPlinth).toBeUndefined();
});

it('отдаёт приоритет видимому стыку и прямым указаниям о цоколе', () => {
  const layout = markout(), initial = structuredClone(layout);
  const [block] = layout.blocks;
  block.mounting = { support: 'plinth', evidence: 'visual', basis: 'Виден стык переднего цоколя с боковиной.' };
  refinePhotographicMounting(layout, initial, photo('two-lines'));
  expect(block.mounting.support).toBe('plinth');
  expect(block.mounting.floorBand).toBeUndefined();
  expect(resolvePhotoMount(block, 2340, [], true, new Set()).inferPlinth).toBe(true);

  const base = 'Габариты изделия 1250 × 2340 × 480 мм.';
  const without = compileFastCasework({ layout, brief: base + ' Шкаф без цоколя.' });
  expect(without.spec.modules.every(module => module.plinth === 0 && !module.hanging)).toBe(true);
  const required = compileFastCasework({ layout: markout(), brief: base + ' Шкаф на цоколе. Высота цоколя 120 мм.' });
  expect(required.spec.modules.some(module => module.plinth === 120)).toBe(true);
});
