import { describe, expect, it } from 'vitest';
import type { DimensionGroup } from '../src/dimension-review-types.js';
import { dimensionQuestion } from '../src/dimension-review.js';
import { photoDimensionSchema, type PartitionPerception } from '../src/photo-dimension-perception.js';
import { fitPartitionPhotoAxis } from '../src/slat-photo-layout.js';
import { compileSlatPartition, reviewSlatPartitionAxis } from '../src/slat-partition.js';
import { compileScene } from '../src/scene.js';

const kinds = ['beads', 'slat', 'slat', 'beads', 'slat', 'slat', 'slat'] as const;
const pixels = [13, 47, 112, 148, 180, 246, 309];
const spaces = [62, 45, 45, 62, 45, 45, 45];
const observation = () => photoDimensionSchema.parse({ kind: 'partition', subject: 'Рейки с точёными вставками',
  sources: [{ image: 1, role: 'appearance' }], overview: { image: 1, framing: 'full', pose: 'front', quad: [[20, 20], [360, 20], [360, 1250], [20, 1250]] },
  partition: { image: 1, mounting: 'floor-ceiling', finish: { wood: 'veneer', tone: 'medium' },
    bands: kinds.map(kind => ({ kind, ...(kind === 'beads' && { beadCount: 10, lightLevels: [.24, .76] }) })),
    pixelPattern: { image: 1, visibleSlats: 5, visibleBeadColumns: 2, visibleBeads: [10, 10], heightPx: 1240,
      pitchPx: 65, beadDiameterPx: 31, completeHeight: true, clippedWidth: false, bandCentresPx: pixels } },
}) as PartitionPerception;
const card = (width: number, pitch: number, source: 'user' | 'estimated'): DimensionGroup[] => [{ id: 'product', label: 'Габариты',
  dimensions: [{ id: 'width', label: 'Ширина', valueMm: width, source, basis: 'Согласованный габарит' },
    { id: 'height', label: 'Высота', valueMm: 2400, source: 'user', basis: 'Заданная высота' },
    { id: 'depth', label: 'Глубина', valueMm: 80, source: 'user', basis: 'Заданная глубина' }] },
{ id: 'partition-profile', label: 'Рейки и вставки', dimensions: [
  { id: 'slatWidth', label: 'Ширина рейки', valueMm: 45, source: 'user', basis: 'Заданная ширина рейки' },
  { id: 'slatPitch', label: 'Шаг реек', valueMm: pitch, source, basis: 'Межосевой шаг' },
  { id: 'insertWidth', label: 'Ширина вставки', valueMm: 62, source: 'user', basis: 'Заданный поперечник' }] }];

describe('Рейки и вставки по наблюдаемым поперечным координатам', () => {
  it('размещает жёсткие ряды со своим шагом и оставляет разный просвет между материалами', () => {
    const axis = fitPartitionPhotoAxis(kinds, pixels, spaces)!;
    const width = 640, pitch = axis.pitchAtWidth(width), valid = axis.fit(width, pitch)!;
    expect(valid.positions[0]).toBeCloseTo(0, 5);
    expect(valid.positions.at(-1)! + spaces.at(-1)!).toBeCloseTo(width, 5);
    expect(valid.positions[2] - valid.positions[1]).toBeCloseTo(pitch, 5);
    expect(valid.positions[5] - valid.positions[4]).toBeCloseTo(pitch, 5);
    expect(valid.positions[1] - spaces[0]).not.toBeCloseTo(valid.positions[3] - valid.positions[2] - spaces[2], 2);
    expect(valid.maxError).toBeLessThan(.008);
    expect(axis.fit(230, pitch)).toBeUndefined();
  });

  it('показывает альтернативу до постройки и сохраняет заданные размеры при несовместимом шаге', () => {
    const seen = observation(), groups = card(630, 95, 'user');
    const old = structuredClone(groups);
    const suggested = /ширину около (\d+) мм и шаг около ([\d.]+) мм/u.exec(reviewSlatPartitionAxis(seen, groups) ?? '');
    expect(suggested).not.toBeNull();
    expect(reviewSlatPartitionAxis(seen, card(Number(suggested![1]), Number(suggested![2]), 'user'))).toBeUndefined();
    expect(groups).toEqual(old);
    const message = dimensionQuestion({ groups, snapshot: { kind: 'partition', perception: seen, brief: '', notes: [], imageSizes: [] } });
    expect(message.text).toMatch(/не складываются в наблюдаемое положение полос/u);
    expect(message.kind === 'clarify' && message.dimensionReview?.groups).toEqual(old);
  });

  it('уточняет свободные оценки и переносит их в геометрию с подтверждённой шириной рейки', () => {
    const seen = observation(), groups = card(570, 92, 'estimated');
    expect(reviewSlatPartitionAxis(seen, groups)).toBeUndefined();
    const { spec } = compileSlatPartition(seen, groups, { brief: 'LED 3500 К', notes: [] });
    const scene = compileScene(spec), slats = scene.panels.sort((a, b) => a.min[0] - b.min[0]);
    const w = groups[0].dimensions[0].valueMm, pitch = groups[1].dimensions.find(row => row.id === 'slatPitch')!.valueMm;
    expect(scene.bounds.max[0] - scene.bounds.min[0]).toBeCloseTo(w, 2);
    expect(slats[1].min[0] - slats[0].min[0]).toBeCloseTo(pitch, 2);
    expect(slats.every(slat => Math.abs(slat.max[0] - slat.min[0] - 45) < .002)).toBe(true);
    expect(scene.solids?.filter(solid => solid.role === 'lighting')).toHaveLength(4);
  });
});
