import sharp from 'sharp';
import { expect, it } from 'vitest';
import { refineConstructionPulls, refineFacadeLayout } from '../src/fast-appearance.js';
import type { FastPerception } from '../src/fast-perception.js';

type Box = FastPerception['blocks'][number]['bbox'];
const normalize = (box: Box) => box.map((value, axis) => Math.round(value * 1000 / (axis % 2 ? 500 : 480))) as Box;

async function photograph(style: 'continuous' | 'separate' | 'seam' | 'bar', endsAt = 468) {
  const raw = Buffer.alloc(480 * 500 * 3, 219);
  function fill([left, top, right, bottom]: Box, brightness: number) {
    for (let y = top; y < bottom; y++) raw.fill(brightness, (y * 480 + left) * 3, (y * 480 + right) * 3);
  }
  fill([65, 30, 239, 468], 171);
  fill([241, 30, 411, 468], 165);
  fill([65, 468, 411, 482], 105);
  fill([239, 30, 241, 468], 77);
  if (style === 'continuous') {
    fill([231, 340, 250, endsAt], 103);
    fill([239, 340, 241, endsAt], 62);
  } else if (style === 'separate') {
    fill([222, 340, 234, endsAt], 91);
    fill([247, 340, 259, endsAt], 90);
  } else if (style === 'bar') {
    fill([226, 340, 238, endsAt], 64);
    fill([226, 340, 235, endsAt - 4], 196);
  }
  return sharp(raw, { raw: { width: 480, height: 500, channels: 3 } }).png().toBuffer();
}

function observation(repeat: boolean): FastPerception {
  const shortHint = normalize([236, 228, 244, 254]);
  const pull = { kind: 'recessed' as const, milling: 'uncertain' as const, bbox: shortHint };
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [], blocks: [{ id: 'cabinet', kind: 'cabinet',
    bbox: normalize([65, 30, 411, 468]), faces: repeat ? [{ kind: 'door', count: 2, repeat: 'x', bbox: normalize([65, 30, 411, 468]), pull }] : [
      { kind: 'door', bbox: normalize([65, 30, 240, 468]), pull: { ...pull } },
      { kind: 'door', bbox: normalize([240, 30, 411, 468]), pull: { ...pull } },
    ] }] };
}

it.each([true, false])('измеряет расширение вдоль нижней грани при repeat=%s и исправляет старый короткий диапазон', async repeat => {
  const image = await photograph('continuous');
  const raw = observation(repeat);
  for (const layout of [await refineConstructionPulls(raw, image), await refineFacadeLayout(raw, image, [], [])]) {
    for (const face of layout.blocks[0].faces) {
      const pull = face.pull;
      expect(pull).toMatchObject({ kind: 'recessed', openEdge: 'free', milling: 'edge-open' });
      expect(pull?.basis).toMatch(/Эскиз/u);
      expect(pull?.evidence).toBeUndefined();
      expect(Math.abs(pull!.bbox![1] - 680)).toBeLessThan(6);
      expect(Math.abs(pull!.bbox![3] - 936)).toBeLessThan(6);
      const perLeafWidthPx=(pull!.bbox![2]-pull!.bbox![0])*480/1000;
      // 19 px across both cuts, including the 2 px unmachined joint.
      expect(Math.abs(2*perLeafWidthPx+2-19)).toBeLessThan(4);
    }
  }
  expect(raw.blocks[0].faces[0].pull?.milling).toBe('uncertain');
});

it('возвращает два видимых конца и сохраняет точное требование пользователя к сечению', async () => {
  const raw = observation(true);
  raw.blocks[0].faces[0].pull = { kind: 'recessed', milling: 'edge-open', openEdge: 'free', evidence: 'brief' };
  const result = await refineConstructionPulls(raw, await photograph('continuous', 439));
  const pull = result.blocks[0].faces[0].pull;
  expect(pull).toMatchObject({ evidence: 'brief', milling: 'edge-open', openEdge: 'free' });
  expect(Math.abs(pull!.bbox![1] - 680)).toBeLessThan(6);
  expect(Math.abs(pull!.bbox![3] - 878)).toBeLessThan(6);
});

it.each([true, false])('проверяет видимый стык даже при распознанном нижнем выходе: repeat=%s', async repeat => {
  const raw = observation(repeat);
  for (const face of raw.blocks[0].faces) face.pull = { kind: 'recessed', form: 'recess', milling: 'edge-open',
    openEdge: 'bottom', bbox: normalize([231, 340, 250, 468]) };
  const result = await refineConstructionPulls(raw, await photograph('continuous'));
  expect(result.blocks[0].faces.every(face => face.pull?.openEdge === 'free' && face.pull.bbox?.[3] === 936)).toBe(true);
  const justSeam = await refineConstructionPulls(raw, await photograph('seam'));
  expect(justSeam.blocks[0].faces.every(face => face.pull?.openEdge === 'bottom')).toBe(true);
  raw.blocks[0].faces[0].pull!.evidence = 'brief';
  const signed = await refineConstructionPulls(raw, await photograph('continuous'));
  expect(signed.blocks[0].faces[0].pull?.openEdge).toBe('bottom');
});

it.each(['separate', 'seam'] as const)('сохраняет прежнюю разметку без связанного расширения: %s', async style => {
  const raw = observation(false);
  if (style === 'separate') for (const face of raw.blocks[0].faces) face.pull!.milling = 'face-groove';
  const image = await photograph(style);
  const pulls = (layout: FastPerception) => layout.blocks[0].faces.map(face => face.pull);
  expect(pulls(await refineConstructionPulls(raw, image))).toEqual(pulls(raw));
  expect(pulls(await refineFacadeLayout(raw, image, [], []))).toEqual(pulls(raw));
});

it('сохраняет наружную скобу и запрещает менять явно заданный лицевой паз', async () => {
  const raw = observation(false);
  raw.blocks[0].faces[0].pull = { kind: 'bar', form: 'projecting', bbox: normalize([226, 340, 238, 468]) };
  const bar = await refineFacadeLayout(raw, await photograph('bar'), [], []);
  expect(bar.blocks[0].faces[0].pull).toMatchObject({ kind: 'bar', form: 'projecting' });
  expect(bar.blocks[0].faces[1].pull?.milling).not.toBe('edge-open');
  raw.blocks[0].faces[0].pull = { kind: 'recessed', milling: 'face-groove', evidence: 'brief', bbox: normalize([222, 341, 233, 467]) };
  const groove = await refineConstructionPulls(raw, await photograph('continuous'));
  expect(groove.blocks[0].faces[0].pull).toEqual(raw.blocks[0].faces[0].pull);
});
