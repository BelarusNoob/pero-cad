import { rotateY, yawMatrix } from '@bazis/geometry';
import type { CheckGroup } from './fast-casework-verify.js';
import type { Segment, Vec2, WebSpec } from './spec.js';

export type WallStep = { left: number; right: number; bottom: number };
type WallCut = { id: string; steps: WallStep[]; yaw: CheckGroup['yaw']; y: number };
type Panel = WebSpec['panels'][number];
const round = (value: number) => Math.round(value * 1000) / 1000;

function clippedPanel(panel: Panel, base: Panel, cut: WallCut): Panel {
  const direction = rotateY([1, 0, 0], yawMatrix(cut.yaw));
  const axis = Math.abs(direction[0]) > .5 ? 'x' : 'z';
  const reverse = direction[axis === 'x' ? 0 : 2] < 0;
  const offset = panel[axis] - base[axis];
  const from = round(reverse ? base.uSize - offset - panel.uSize : offset);
  const end = round(from + panel.uSize);
  const clipped = cut.steps.map(step => ({ left: Math.max(from, step.left), right: Math.min(end, step.right), bottom: step.bottom }))
    .filter(step => step.right - step.left > .001);
  if (!clipped.length) return panel;
  const low = Math.min(...clipped.map(step => step.bottom)), y = round(cut.y + low);
  const vSize = round(panel.y + panel.vSize - y);
  if (clipped.every(step => step.bottom === low)) return { ...panel, y, vSize };
  const u = (mm: number) => round(reverse ? end - mm : mm - from);
  const points: Vec2[] = [];
  for (const step of clipped) {
    const level = round(step.bottom - low);
    const previous = points.at(-1);
    if (previous && previous[1] === level) previous[0] = u(step.right);
    else points.push([u(step.left), level], [u(step.right), level]);
  }
  points.push([u(end), vSize], [u(from), vSize]);
  if (reverse) points.reverse();
  const contour: Segment[] = points.map((start, i) => ({ type: 'line', start, end: points[(i + 1) % points.length] }));
  return { ...panel, y, vSize, outline: 'custom', contours: [contour] };
}

/** The base and each slat share the real stepped lower edge inside the installation depth. */
export function cutFastWallPanels(panels: WebSpec['panels'], cuts: WallCut[]) {
  const byId = new Map(panels.map(panel => [panel.id, panel]));
  const byGroup = new Map(cuts.flatMap(cut => {
    const base = byId.get(cut.id);
    return base?.groupId ? [[base.groupId, { base, cut }] as const] : [];
  }));
  return panels.map(panel => {
    const wall = panel.groupId && byGroup.get(panel.groupId);
    if (!wall || (wall.base.id !== panel.id && !panel.id.startsWith(wall.base.id + '-slat-'))) return panel;
    return clippedPanel(panel, wall.base, wall.cut);
  });
}
