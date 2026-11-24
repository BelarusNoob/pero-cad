import { describe, expect, it } from 'vitest';
import { arc, line, rectangle } from '../src/contours.js';
import { framePoint } from '../src/frames.js';
import { compileScene } from '../src/scene.js';
import { applyPanelEdit } from '../src/scene-edits-panel.js';
import type { PanelEdit } from '../src/scene-edits-schema.js';
import { material, webSpecSchema, type Vec2, type Vec3 } from '../src/spec.js';

type EditInput = { [Action in PanelEdit['action']]: Omit<Extract<PanelEdit, { action: Action }>, 'target'> }[PanelEdit['action']];

const cutter = {
  id: 'groove', name: 'Паз', face: 'min' as const, path: [line([75, 200], [430, 200])],
  profile: [[-4, 0], [-4, 3], [4, 3], [4, 0]] as Vec2[],
};
const tape = { materialId: 'edge-oak', thickness: 1, width: 30 };

function fixture(panelFields: Record<string, unknown> = {}) {
  const scene = compileScene(webSpecSchema.parse({ version: 1, name: 'Модель', panels: [
    { id: 'panel', name: 'Проверяемая панель', plane: 'xy', x: 80, y: 120, z: 180, uSize: 600,
      vSize: 400, thickness: 18, materialId: 'board-oak', ...panelFields },
    { id: 'neighbor', name: 'Соседняя панель', plane: 'xy', x: 900, uSize: 400, vSize: 400, thickness: 18, materialId: 'board-white' },
  ] }));
  scene.materials.push(material('edge-oak'), material('edge-white'));
  const [panel, neighbor] = scene.panels;
  const edit = (patch: EditInput, from = panel) => applyPanelEdit(scene, from, {
    target: { kind: 'part', id: from.id }, ...patch,
  } as PanelEdit);
  return { scene, panel, neighbor, edit };
}

function samePoint(a: Vec3, b: Vec3) {
  for (let i = 0; i < 3; i++) expect(a[i]).toBeCloseTo(b[i], 8);
}

describe('локальные операции над существующей панелью', () => {
  it('меняет одну кромку, различает внешний контур и вырез и сохраняет соседние детали', () => {
    const { scene, panel, neighbor, edit } = fixture({ outline: 'custom', contours: [rectangle(600, 400), [{ type: 'circle', center: [300, 180], radius: 40 }]] });
    const source = structuredClone(scene);
    const a = edit({ action: 'setEdge', selector: { kind: 'side', side: 'right' }, edge: tape });
    const b = edit({ action: 'setEdge', selector: { kind: 'segment', contourIndex: 1, segmentIndex: 0 },
      edge: { materialId: 'edge-white', thickness: 1 } }, a);
    expect(b.edges).toEqual([
      { ...tape, contourIndex: 0, segmentIndex: 1 },
      { materialId: 'edge-white', thickness: 1, width: 20, contourIndex: 1, segmentIndex: 0 },
    ]);
    const removed = edit({ action: 'setEdge', selector: { kind: 'side', side: 'right' }, edge: null }, b);
    expect(removed.edges).toEqual([b.edges[1]]);
    expect(edit({ action: 'setEdge', selector: { kind: 'side', side: 'left' }, edge: null }, b)).toBe(b);
    expect(() => edit({ action: 'setEdge', selector: { kind: 'segment', segmentIndex: 80 }, edge: tape })).toThrow(/участок 80/);
    expect(() => edit({ action: 'setEdge', selector: { kind: 'side', side: 'right' }, edge: { ...tape, materialId: 'board-oak' } })).toThrow(/списке кромок/);
    expect(scene).toEqual(source);
    expect(scene.panels).toEqual([panel, neighbor]);
  });

  it('при resize с max-якорем удерживает повёрнутую рамку, сверление и траекторию паза в мире', () => {
    const { panel, edit } = fixture({ rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2], outline: 'custom',
      contours: [rectangle(600, 400), [{ type: 'circle', center: [500, 320], radius: 30 }]], milling: [cutter] });
    const drilled = edit({ action: 'addHole', hole: { name: 'Присадка', center: [190, 90], diameter: 8, depth: 12, face: 'max' } });
    const resized = edit({ action: 'resizePanel', size: { u: 680, v: 460, thickness: 24 }, anchor: 'max' }, drilled);
    expect(resized.frame).toMatchObject({ width: 680, height: 460, thickness: 24, rotation: panel.frame!.rotation });
    samePoint(framePoint(resized.frame!, [680, 460, 24]), framePoint(panel.frame!, [600, 400, 18]));
    expect(resized.holes[0]).toMatchObject({ name: 'Присадка', center: [270, 150], depth: 12, face: 'max' });
    samePoint(framePoint(resized.frame!, [...resized.holes[0].center, 24]), framePoint(panel.frame!, [190, 90, 18]));
    expect(resized.milling?.[0].path[0]).toEqual(line([155, 260], [510, 260]));
    expect(resized.contours?.[1]).toEqual([{ type: 'circle', center: [580, 380], radius: 30 }]);
    expect(resized.min[2]).toBeCloseTo(-420);
    expect(() => edit({ action: 'resizePanel', size: { thickness: 8 } }, drilled)).toThrow(/глубина отверстия «Присадка»/);
    expect(drilled.holes[0].center).toEqual([190, 90]);
  });

  it('переносит кромки прямых участков и продолжает одинаковую ленту на скруглённом углу', () => {
    const { panel, edit } = fixture({ rotation: [0.5, 0.5, 0.5, 0.5] });
    const one = edit({ action: 'setEdge', selector: { kind: 'side', side: 'bottom' }, edge: tape });
    const both = edit({ action: 'setEdge', selector: { kind: 'side', side: 'right' }, edge: tape }, one);
    const result = edit({ action: 'treatCorners', corners: ['bottom-right'], treatment: 'round', size: 40 }, both);
    expect(result.contours?.[0]).toEqual([
      line([0, 0], [560, 0]), arc([560, 0], [600, 40], [560, 40]), line([600, 40], [600, 400]),
      line([600, 400], [0, 400]), line([0, 400], [0, 0]),
    ]);
    expect(result.edges.map(edge => edge.segmentIndex).sort()).toEqual([0, 1, 2]);
    samePoint(result.min, panel.min);
    samePoint(result.max, panel.max);
    expect(result.frame).toEqual(panel.frame);
    const bevel = edit({ action: 'treatCorners', corners: ['bottom-right'], treatment: 'chamfer', size: 30 }, one);
    expect(bevel.contours?.[0][1]).toEqual(line([570, 0], [600, 30]));
    expect(bevel.edges).toEqual([{ ...tape, contourIndex: 0, segmentIndex: 0 }]);
    expect(() => edit({ action: 'resizePanel', size: { u: 620 } }, result)).toThrow(/плоский прямоугольный/);
  });

  it('поясняет, когда скругление отрезает присадку или полностью съедает оклеенную сторону', () => {
    const { edit } = fixture({ uSize: 160, vSize: 300 });
    const edged = edit({ action: 'setEdge', selector: { kind: 'side', side: 'bottom' }, edge: tape });
    const drilled = edit({ action: 'addHole', hole: { name: 'Угловая присадка', center: [10, 10], diameter: 10, depth: 10, face: 'min' } });
    expect(() => edit({ action: 'treatCorners', corners: ['bottom-left'], treatment: 'round', size: 75 }, drilled)).toThrow(/Угловая присадка/);
    expect(() => edit({ action: 'treatCorners', corners: ['bottom-left', 'bottom-right'], treatment: 'round', size: 80 }, edged)).toThrow(/прямого участка/);
    expect(() => edit({ action: 'treatCorners', corners: ['bottom-left', 'bottom-right'], treatment: 'round', size: 81 }, edged)).toThrow(/пересекается/);
  });

  it('заменой контура сохраняет мировые координаты отверстия и переносит ленту только при однозначном соответствии', () => {
    const { panel, edit } = fixture({ plane: 'xz' });
    const holePanel = edit({ action: 'addHole', hole: { center: [250, 120], diameter: 10, depth: 9, face: 'min' } });
    const circle = [{ type: 'circle' as const, center: [250, 120] as Vec2, radius: 80 }];
    const updated = edit({ action: 'replaceContours', contours: [circle] }, holePanel);
    expect(updated.contours).toEqual([[{ type: 'circle', center: [80, 80], radius: 80 }]]);
    expect(updated.holes[0].center).toEqual([80, 80]);
    expect(updated.min).toEqual([250, 120, 220]);
    expect(updated.max).toEqual([410, 138, 380]);

    const marked = edit({ action: 'setEdge', selector: { kind: 'side', side: 'top' }, edge: tape });
    const reverse = rectangle(600, 400).slice().reverse().map(s => line(s.end, s.start));
    const transferred = edit({ action: 'replaceContours', contours: [reverse] }, marked);
    expect(transferred.edges).toEqual([{ ...tape, contourIndex: 0, segmentIndex: 1 }]);
    expect(() => edit({ action: 'replaceContours', contours: [circle] }, marked)).toThrow(/не переносится однозначно/);
    expect(panel.contours).toEqual([rectangle(600, 400)]);
  });

  it('проверяет контур, сверление и пазы при добавлении или полной замене', () => {
    const { edit } = fixture();
    const added = edit({ action: 'addMilling', operation: cutter });
    expect(added.milling).toEqual([cutter]);
    expect(() => edit({ action: 'addMilling', operation: cutter }, added)).toThrow(/повторяется/);
    expect(() => edit({ action: 'addHole', hole: { center: [180, 200], diameter: 10, depth: 12, face: 'min' } }, added)).toThrow(/фрезеровки пересекает/);
    const drilled = edit({ action: 'replaceHoles', holes: [{ center: [180, 80], diameter: 10, depth: 12, face: 'min' }] }, added);
    expect(drilled.milling).toEqual([cutter]);
    expect(edit({ action: 'replaceMilling', operations: [] }, drilled).holes).toEqual(drilled.holes);
    expect(() => edit({ action: 'replaceContours', contours: [rectangle(600, 400), [{ type: 'circle', center: [550, 200], radius: 80 }]] })).toThrow(/пересекаются/);
    expect(() => edit({ action: 'replaceContours', contours: [rectangle(600, 400), [{ type: 'circle', center: [57, 150], radius: 57 }]] })).toThrow(/соприкасаются|зазором от торца/);
    expect(() => edit({ action: 'replaceContours', contours: [[line([0, 0], [400, 0]), line([400, 0], [400, 400])]] })).toThrow(/совпадать/);
    expect(() => edit({ action: 'replaceContours', contours: [] })).toThrow(/внешний контур/);
  });
});
