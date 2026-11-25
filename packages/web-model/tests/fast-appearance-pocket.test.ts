import sharp from 'sharp';
import { expect, it } from 'vitest';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileScene } from '../src/scene.js';

type Box = FastPerception['blocks'][number]['bbox'];
const width = 500, height = 640;
const normalized = (box: Box) => box.map((value, axis) => Math.round(value * 1000 / (axis % 2 ? height : width))) as Box;

async function photograph(kind: 'rim' | 'light-only' | 'obscured') {
  const raw = Buffer.alloc(width * height * 3, 222);
  function fill([left, top, right, bottom]: Box, tone: number) {
    for (let y = top; y < bottom; y++) raw.fill(tone, (y * width + left) * 3, (y * width + right) * 3);
  }
  fill([42, 26, 307, 590], 173);
  fill([308, 48, 447, 515], 58);
  for (let y = 350; y < 515; y++) {
    const value = Math.max(60, Math.round(132 - (y - 350) * .83));
    fill([308, y, 447, y + 1], value);
  }
  if (kind !== 'light-only') {
    fill([308, 420, kind === 'obscured' ? 360 : 447, 424], 113);
    fill([308, 424, 447, 515], 52);
  }
  fill([309, 515, 448, 537], 137);
  fill([309, 537, 448, 590], 82);
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

function observation(): FastPerception {
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{ id: 'hall', kind: 'cabinet',
    bbox: normalized([42, 26, 448, 590]), faces: [{ kind: 'door', bbox: normalized([42, 26, 307, 590]) },
      { kind: 'open', bbox: normalized([308, 48, 447, 537]) },
      { kind: 'drawer', bbox: normalized([308, 537, 447, 590]) }],
  }], accessories: [
    { id: 'rim-hint', parentId: 'hall', kind: 'shelf', projection: 'flush', pocketId: 'lit-bay', bbox: normalized([308, 345, 447, 368]) },
    { id: 'light', parentId: 'hall', kind: 'light', pocketId: 'lit-bay', bbox: normalized([308, 345, 447, 368]) },
    { id: 'seat', parentId: 'hall', kind: 'seat', projection: 'flush', pocketId: 'drawer-seat', bbox: normalized([308, 515, 447, 537]) },
  ] };
}

it('находит пропущенную границу небольшого кармана между подсветкой и сиденьем', async () => {
  const source = observation();
  const result = await refineFacadeLayout(source, await photograph('rim'), [], []);
  const [pocket] = result.blocks[0].pockets!;
  expect(pocket).toMatchObject({ id: 'lit-bay', shape: 'inset', evidence: 'visual' });
  expect(pocket.setbackMm).toBeUndefined();
  expect(result.blocks[0].mounting).toBeUndefined();
  const [, top, , bottom] = pocket.opening.map((coordinate, i) => coordinate * (i % 2 ? height : width) / 1000);
  expect(Math.abs(top - 350)).toBeLessThan(3);
  expect(Math.abs(bottom - 424)).toBeLessThan(3);
  expect(result.blocks[0].faces.find(face => face.kind === 'open')?.bbox).toEqual(source.blocks[0].faces[1].bbox);
  expect(result.accessories.find(part => part.kind === 'seat')?.pocketId).toBe('drawer-seat');
  expect(source.blocks[0].pockets).toBeUndefined();
});

it.each(['light-only', 'obscured'] as const)('оставляет размеры проёма неизвестными без протяжённого нижнего откоса: %s', async kind => {
  const result = await refineFacadeLayout(observation(), await photograph(kind), [], []);
  expect(result.blocks[0].pockets).toBeUndefined();
});

it('сохраняет подтверждённый описатель и требует общей ссылки для света и полки', async () => {
  const input = observation();
  const image = await photograph('rim');
  input.accessories[1].pocketId = 'separate';
  expect((await refineFacadeLayout(input, image, [], [])).blocks[0].pockets).toBeUndefined();
  input.accessories[1].pocketId = 'lit-bay';
  input.blocks[0].pockets = [{ id: 'lit-bay', shape: 'surface', evidence: 'brief', opening: normalized([308, 345, 447, 368]) }];
  expect((await refineFacadeLayout(input, image, [], [])).blocks[0].pockets).toEqual(input.blocks[0].pockets);
});

function withoutLinks() {
  const source = observation();
  source.accessories.forEach(part => {
    delete part.pocketId;
    delete part.projection;
  });
  const [shelf, light] = source.accessories;
  shelf.bbox = normalized([307, 339, 450, 352]);
  light.bbox = normalized([307, 327, 450, 342]);
  return source;
}

it('привязывает смещённые отметки света и откоса по общему пролёту без pocketId', async () => {
  const input = withoutLinks();
  const result = await refineFacadeLayout(input, await photograph('rim'), [], []);
  const [pocket] = result.blocks[0].pockets!;
  const [, top, , bottom] = pocket.opening.map((coordinate, axis) => coordinate * (axis % 2 ? height : width) / 1000);
  expect(Math.abs(top - 350)).toBeLessThan(3);
  expect(Math.abs(bottom - 424)).toBeLessThan(3);
  expect(result.accessories.find(part => part.kind === 'shelf')).toMatchObject({ pocketId: pocket.id, projection: 'flush' });
  expect(result.accessories.find(part => part.kind === 'light')?.pocketId).toBe(pocket.id);
  expect(pocket.setbackMm).toBeUndefined();

  const built = compileFastCasework({ layout: result, brief: 'Габариты корпуса 1100 × 1700 × 420 мм.' });
  const scene = compileScene(built.spec);
  const facing = scene.panels.find(part => part.name === 'Передняя стенка кармана')!;
  const sill = scene.panels.find(part => part.name === 'Нижний откос кармана')!;
  const lights = scene.solids!.filter(part => part.role === 'lighting');
  const seat = scene.solids!.find(part => part.role === 'seat')!;
  expect(lights).toHaveLength(1);
  expect(lights[0].min[2]).toBeCloseTo(sill.min[2], 3);
  expect(seat.max[2]).toBeCloseTo(facing.min[2], 3);
  expect(scene.panels.filter(part => part.role === 'shelf')).toHaveLength(0);

  result.accessories.find(part => part.kind === 'shelf')!.projection = 'projecting';
  const separate = compileFastCasework({ layout: result, brief: 'Габариты корпуса 1100 × 1700 × 420 мм.' });
  expect(compileScene(separate.spec).panels.filter(part => part.role === 'shelf')).toHaveLength(1);
});

it('сохраняет раздельные или неоднозначные физические элементы даже при двух видимых линиях', async () => {
  const image = await photograph('rim');
  const projecting = withoutLinks();
  projecting.accessories[0].projection = 'projecting';
  const projected = await refineFacadeLayout(projecting, image, [], []);
  expect(projected.blocks[0].pockets).toBeUndefined();
  expect(projected.accessories[0]).toEqual(projecting.accessories[0]);

  const surface = withoutLinks();
  surface.blocks[0].pockets = [{ id: 'different-surface', shape: 'surface', evidence: 'visual', opening: normalized([308, 350, 447, 424]) }];
  expect((await refineFacadeLayout(surface, image, [], [])).blocks[0].pockets).toEqual(surface.blocks[0].pockets);

  const ambiguous = withoutLinks();
  ambiguous.accessories.push({ ...ambiguous.accessories[1], id: 'light-two' });
  expect((await refineFacadeLayout(ambiguous, image, [], [])).blocks[0].pockets).toBeUndefined();

  const separate = withoutLinks();
  separate.accessories[0].bbox = normalized([308, 382, 447, 391]);
  expect((await refineFacadeLayout(separate, image, [], [])).blocks[0].pockets).toBeUndefined();
  expect((await refineFacadeLayout(withoutLinks(), await photograph('light-only'), [], [])).blocks[0].pockets).toBeUndefined();
});
