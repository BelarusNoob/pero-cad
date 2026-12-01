import { describe, expect, it } from 'vitest';
import { makeGlb } from '../src/glb.js';
import { buildPlannerBlockSpec, plannerTemplates } from '../src/planner-catalog.js';
import type { PlannerDimensions } from '../src/planner-catalog.js';
import { compileScene } from '../src/scene.js';
import { verifyGlbParts } from '../src/verify-glb.js';

const expected = [
  ['base-door', 'lower', 600, 900, 620],
  ['base-drawers', 'lower', 600, 900, 620],
  ['sink-base', 'lower', 800, 900, 620],
  ['appliance-base', 'lower', 600, 900, 620],
  ['wall-door', 'upper', 600, 720, 340],
  ['tall-pantry', 'tall', 600, 2400, 620],
  ['corner-filler', 'filler', 100, 900, 18],
] as const;
const yawCases = [0, 90, 180, 270] as const;
const lower: PlannerDimensions = { widthMm: 600, heightMm: 900, depthMm: 620 };

function command(templateId = 'base-door', dimensions = lower) {
  return { instanceId: 'made-1', templateId, templateVersion: 1, dimensions };
}

describe('Каталог параметрических кухонных блоков', () => {
  it('публикует семь стабильных версий и собирает штатные блоки с заданным габаритом', () => {
    expect(plannerTemplates.map(({ id, version, group, defaults: d }) =>
      [id, group, d.widthMm, d.heightMm, d.depthMm, version]))
      .toEqual(expected.map(item => [...item, 1]));
    expect(Object.isFrozen(plannerTemplates) && plannerTemplates.every(item =>
      [item, item.defaults, item.min, item.max].every(Object.isFrozen))).toBe(true);
    for (const [id, , width, height, depth] of expected) {
      const scene = compileScene(buildPlannerBlockSpec(command(id, { widthMm: width, heightMm: height, depthMm: depth })));
      verifyGlbParts(makeGlb(scene), scene);
      expect(scene.bounds.min).toEqual([0, 0, 0]);
      expect(scene.bounds.max).toEqual([width, height, depth]);
      expect(scene.modules.map(item => item.id)).toEqual(['made-1']);
      expect(scene.panels.every(item => item.moduleId === 'made-1')).toBe(true);
    }
  });

  it('строит и проверяет GLB на всех комбинациях границ и поворотов', () => {
    let checked = 0;
    for (const template of plannerTemplates) {
      for (const widthMm of new Set([template.min.widthMm, template.max.widthMm])) {
        for (const heightMm of new Set([template.min.heightMm, template.max.heightMm])) {
          for (const depthMm of new Set([template.min.depthMm, template.max.depthMm])) {
            for (const yaw of yawCases) {
              const pose = { x: 1200, y: 1450, z: 2300, yaw };
              const spec = buildPlannerBlockSpec({ ...command(template.id, { widthMm, heightMm, depthMm }), pose });
              const scene = compileScene(spec);
              const depthAlongX = yaw === 90 || yaw === 270;
              const spans = depthAlongX ? [depthMm, heightMm, widthMm] : [widthMm, heightMm, depthMm];
              for (const [axis, span] of spans.entries())
                expect(scene.bounds.max[axis] - scene.bounds.min[axis]).toBeCloseTo(span, 7);
              expect(scene.bounds.min[1]).toBeCloseTo(pose.y, 7);
              verifyGlbParts(makeGlb(scene), scene);
              checked++;
            }
          }
        }
      }
    }
    expect(checked).toBe(208);
  });

  it('сохраняет ID экземпляра и первой створки при смене ширины и добавляет вторую створку', () => {
    const before = buildPlannerBlockSpec(command());
    const after = buildPlannerBlockSpec(command('base-door', { ...lower, widthMm: 720 }));
    expect(before.modules[0]).toMatchObject({ id: 'made-1', doors: 1 });
    expect(after.modules[0]).toMatchObject({ id: 'made-1', doors: 2 });
    const fronts = (spec: typeof before) => compileScene(spec).panels.filter(item => item.role === 'front').map(item => item.id);
    expect(fronts(after)).toHaveLength(2);
    expect(fronts(after)[0]).toBe(fronts(before)[0]);
    expect(buildPlannerBlockSpec(command())).toEqual(before);
  });

  it('оставляет монтажный вырез под мойку, открытую нишу под технику и три рабочие коробки', () => {
    const sink = buildPlannerBlockSpec(command('sink-base', { ...lower, widthMm: 800 }));
    expect(sink.modules[0]).toMatchObject({
      back: false, worktopOpenings: [{ x: 160, z: 115, width: 480, depth: 390, radius: 12 }],
    });
    const sinkScene = compileScene(sink);
    for (const role of ['countertop', 'top'])
      expect(sinkScene.panels.find(part => part.role === role)?.contours).toHaveLength(2);
    const niche = buildPlannerBlockSpec(command('appliance-base'));
    expect(niche.modules[0]).toMatchObject({ doors: 0, drawers: 0, shelves: 0, back: false });
    const boxes = compileScene(buildPlannerBlockSpec(command('base-drawers')));
    expect(boxes.panels.filter(item => item.role === 'drawer-front')).toHaveLength(3);
    expect(boxes.groups?.filter(item => item.properties?.BAZIS_AUTO_ROLE === 'drawer')).toHaveLength(3);
  });

  it('отклоняет неизвестные ID и версии, размеры вне диапазона и недопустимое положение', () => {
    for (const input of [
      { ...command(), instanceId: 'id с пробелом' },
      command('missing'),
      { ...command(), templateVersion: 2 },
      command('base-door', { ...lower, widthMm: 299.9 }),
      command('base-drawers', { ...lower, depthMm: 750.1 }),
      command('base-door', { ...lower, heightMm: Number.NaN }),
      command('corner-filler', { widthMm: 100, heightMm: 900, depthMm: 19 }),
      { ...command(), pose: { x: 30001, y: 0, z: 0, yaw: 0 as const } },
      { ...command(), pose: { x: 0, y: 0, z: Number.POSITIVE_INFINITY, yaw: 0 as const } },
    ]) {
      expect(() => buildPlannerBlockSpec(input)).toThrow(expect.objectContaining({ code: 'MODEL_INVALID' }));
    }
  });
});
