import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { makeGlb } from '../src/glb.js';
import { buildPlannerBlockSpec, isPlannerStorageTemplate, plannerTemplates } from '../src/planner-catalog.js';
import type { PlannerDimensions } from '../src/planner-catalog.js';
import { buildPlannerScene } from '../src/planner-layout.js';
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
const planned = {
  lower: ['base-open', 'base-cooktop', 'base-deep-drawers', 'base-cargo'],
  upper: ['wall-open', 'wall-glazed', 'wall-top-flap'],
  tall: ['tall-oven-stack'],
  wardrobes: ['wardrobe-long-hang', 'wardrobe-double-hang', 'wardrobe-split', 'wardrobe-drawers',
    'wardrobe-mirror', 'wardrobe-loft', 'wardrobe-open-dressing'],
  dressers: ['chest-four', 'chest-five', 'chest-double', 'chest-drawer-door', 'chest-open-niche'],
  shelves: ['bookcase-closed-back', 'shelves-grid', 'shelves-staggered', 'shelves-open-divider', 'shelves-wall-hollow'],
  hallway: ['hall-flap-shoes', 'hall-open-shoes', 'hall-bench', 'hall-bench-drawer', 'hall-side-by-side'],
};

function command(templateId = 'base-door', dimensions = lower) {
  return { instanceId: 'made-1', templateId, templateVersion: 1, dimensions };
}

describe('Каталог параметрических блоков', () => {
  it('публикует 37 отдельных версий в кухонных и интерьерных группах', () => {
    expect(plannerTemplates).toHaveLength(37);
    const newTemplates = plannerTemplates.slice(expected.length);
    for (const [group, ids] of Object.entries(planned)) {
      expect(newTemplates.filter(item => item.group === group).map(item => item.id)).toEqual(ids);
    }
    expect(new Set(plannerTemplates.map(({ id, version }) => `${id}@${version}`)).size).toBe(37);
    for (const template of newTemplates) {
      expect(template.version).toBe(1);
      expect(template.aliases?.length).toBeGreaterThan(0);
      expect(Object.isFrozen(template.aliases)).toBe(true);
      for (const axis of ['widthMm', 'heightMm', 'depthMm'] as const) {
        expect(template.min[axis]).toBeLessThan(template.defaults[axis]);
        expect(template.defaults[axis]).toBeLessThan(template.max[axis]);
      }
    }
  });

  it('публикует семь стабильных версий и собирает штатные блоки с заданным габаритом', () => {
    expect(plannerTemplates.slice(0, expected.length).map(({ id, version, group, defaults: d }) =>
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
    for (const template of plannerTemplates.slice(0, expected.length)) {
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

  it('побайтно повторяет прежние спецификации, предпросмотры и общую столешницу', () => {
    const specs = createHash('sha256');
    const glbs = createHash('sha256');
    for (const { id, defaults } of plannerTemplates.slice(0, expected.length)) {
      for (const yaw of yawCases) {
        const spec = buildPlannerBlockSpec({ instanceId: 'stable-v1', templateId: id, templateVersion: 1,
          dimensions: defaults, pose: { x: 1200, y: 1450, z: 2300, yaw } });
        specs.update(JSON.stringify(spec)).update('\0');
        glbs.update(makeGlb(compileScene(spec)));
      }
    }
    expect(specs.digest('hex')).toBe('5a59fabac75d1004aa8e5d5125d778ead949554c3970f2d2d2bcd12435bed9ba');
    expect(glbs.digest('hex')).toBe('2dbc77af27f2847277f5ba23e84b0919d9af2529b9d4da3dd5140a59ee5ac34d');
    const room = buildPlannerScene('Frozen planner v1', { schemaVersion: 1,
      room: { widthMm: 4000, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] },
      blocks: [{ id: 'old-door', templateId: 'base-door', templateVersion: 1, dimensions: lower,
        wall: 'back', offsetMm: 100, elevationMm: 0 }, {
        id: 'old-sink', templateId: 'sink-base', templateVersion: 1, dimensions: { ...lower, widthMm: 800 },
        wall: 'back', offsetMm: 700, elevationMm: 0,
      }],
    });
    expect(createHash('sha256').update(makeGlb(room)).digest('hex'))
      .toBe('6e3178552e7166fcc6d82185c4692a1c2beb4471c1d83ed06c97cfd91ee6b94f');
  });

  it('проверяет габариты прямоугольных рецептов во всех сочетаниях допустимых размеров и поворотов', () => {
    const newTemplates = plannerTemplates.slice(expected.length);
    expect(newTemplates.filter(item => isPlannerStorageTemplate(item.id))).toHaveLength(18);
    for (const template of newTemplates) {
      const { min, max, defaults } = template;
      const corners = [min.widthMm, max.widthMm].flatMap(widthMm => [min.heightMm, max.heightMm].flatMap(heightMm =>
        [min.depthMm, max.depthMm].map(depthMm => ({ widthMm, heightMm, depthMm }))));
      for (const dims of [defaults, ...corners]) {
        for (const yaw of yawCases) {
          const scene = compileScene(buildPlannerBlockSpec({ ...command(template.id, dims),
            pose: { x: 1200, y: 1450, z: 2300, yaw } }));
          const { widthMm, heightMm, depthMm } = dims;
          const size = yaw % 180 === 0 ? [widthMm, heightMm, depthMm] : [depthMm, heightMm, widthMm];
          for (const [axis, extent] of size.entries())
            expect(scene.bounds.max[axis] - scene.bounds.min[axis], template.id).toBeCloseTo(extent, 7);
          expect(scene.bounds.min[1]).toBe(1450);
          expect(scene.modules.map(item => item.id)).toEqual(['made-1']);
          expect(scene.panels.every(item => item.moduleId === 'made-1')).toBe(true);
          expect(scene.motionWarnings ?? [], template.id).toHaveLength(0);
          verifyGlbParts(makeGlb(scene), scene);
        }
      }
    }
  }, 20_000);

  it('воспроизводит вырез, стекло, выдвижные коробки и реальное расположение перегородок', () => {
    function sceneOf(id: string) {
      const item = plannerTemplates.find(item => item.id === id)!;
      return compileScene(buildPlannerBlockSpec(command(id, item.defaults)));
    }
    const cooking = sceneOf('base-cooktop');
    expect(cooking.panels.find(part => part.role === 'countertop')?.contours).toHaveLength(2);
    const glazed = sceneOf('wall-glazed');
    expect(glazed.panels.filter(part => part.role === 'front').map(part => part.materialId))
      .toEqual(['front-glass-clear-6', 'front-glass-clear-6']);
    expect(glazed.motions?.map(item => item.tracks[0].type)).toEqual(['hinge', 'hinge']);
    for (const [id, count] of [['base-deep-drawers', 2], ['chest-four', 4], ['chest-five', 5]] as const) {
      const scene = sceneOf(id);
      expect(scene.panels.filter(part => part.role === 'drawer-front')).toHaveLength(count);
      expect(scene.motions?.every(motion => motion.tracks.length === 1 && motion.tracks[0].type === 'slide')).toBe(true);
      expect(scene.motions).toHaveLength(count);
    }
    const grid = sceneOf('shelves-grid');
    expect(grid.panels.filter(part => part.role === 'partition')).toHaveLength(2);
    const staggered = sceneOf('shelves-staggered').panels.filter(part => part.role === 'partition');
    expect(staggered).toHaveLength(4);
    expect(new Set(staggered.map(part => part.min[0])).size).toBe(4);
    expect(sceneOf('shelves-open-divider').panels.some(part => part.role === 'back')).toBe(false);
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
