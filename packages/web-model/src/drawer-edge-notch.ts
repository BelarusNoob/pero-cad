import { modelError, type FreePanel, type Segment, type Vec2 } from './spec.js';

type Notch = { widthMm: number; dropMm: number; centerMm?: number };
const line = (start: Vec2, end: Vec2): Segment => ({ type: 'line', start, end });
const arc = (start: Vec2, end: Vec2, center: Vec2, clockwise: boolean): Segment =>
  ({ type: 'arc', start, end, center, clockwise });

/** A through notch in the upper edge, with a tangent entry and a round ligament at the root. */
export function cutDrawerEdgeNotch(panel: FreePanel, { widthMm, dropMm, centerMm }: Notch): FreePanel {
  const { uSize: width, vSize: height } = panel, center = centerMm ?? width / 2;
  const left = center - widthMm / 2, right = center + widthMm / 2, floor = height - dropMm;
  if (panel.bend || panel.outline !== 'rectangle' || panel.contours || ![widthMm, dropMm, center].every(Number.isFinite) ||
      widthMm < 24 || dropMm < 6 || left < panel.thickness || width - right < panel.thickness ||
      floor < 2 * panel.thickness)
    throw modelError('MODEL_INVALID', panel.name + ' — выемка не оставляет опору по краям или ниже захвата.');

  // Choose the slope from the available half-span and keep the initial opening and the depth exact.
  const angle = Math.atan2(dropMm, Math.min(.67 * dropMm, .28 * widthMm));
  const radius = Math.min(4, dropMm * .23, widthMm * .048);
  const sine = Math.sin(angle), cos = Math.cos(angle), base = radius * (1 - cos);
  const approach: Vec2 = [right, height];
  const shoulder: Vec2 = [right - radius * sine, height - base];
  const tangent = (dropMm - 2 * base) / Math.tan(angle);
  const root: Vec2 = [shoulder[0] - tangent - radius * sine, floor];
  const foot: Vec2 = [root[0] + radius * sine, floor + base];
  const mirror = ([x, y]: Vec2): Vec2 => [2 * center - x, y];
  const upperCenter: Vec2 = [right, height - radius], lowerCenter: Vec2 = [root[0], floor + radius];
  return {
    ...panel, outline: 'custom', contours: [[
      line([0, 0], [width, 0]), line([width, 0], [width, height]), line([width, height], approach),
      arc(approach, shoulder, upperCenter, false), line(shoulder, foot), arc(foot, root, lowerCenter, true),
      line(root, mirror(root)),
      arc(mirror(root), mirror(foot), mirror(lowerCenter), true), line(mirror(foot), mirror(shoulder)),
      arc(mirror(shoulder), mirror(approach), mirror(upperCenter), false), line(mirror(approach), [0, height]),
      line([0, height], [0, 0]),
    ]],
  };
}
