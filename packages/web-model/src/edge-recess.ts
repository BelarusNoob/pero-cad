import { modelError, type Milling, type Vec2 } from './spec.js';

export type RecessEdge = 'left' | 'right' | 'top' | 'bottom';

export const topFingerGripDefaults = {
  lip: 6,
  drop: 24,
  minimumGap: 21,
  minimumEnd: 20,
  minimumLength: 48,
  minimumBackClearance: 20,
  fingerDiameter: 18,
  rootRadius: 3,
} as const;

/** One straight tool sweep open to the edge of a flat part with an intact backing. */
export function edgeFingerPull(edge: RecessEdge, part: [number, number], length: number, width: number, depth: number,
  along: number, face: Milling['face']): Milling {
  const half = width / 2;
  const overrun = half + .25;
  const [u, v] = part;
  // Viewed from the panel coordinate system the left of each path points into the board.
  const endpoints: Record<RecessEdge, [Vec2, Vec2]> = {
    left: [[half, along + length], [half, along]],
    right: [[u - half, along], [u - half, along + length]],
    top: [[along + length, v - half], [along, v - half]],
    bottom: [[along, half], [along + length, half]],
  };
  const [start, end] = endpoints[edge];
  return { id: 'finger-pull', name: 'Фрезерованный захват', face, boundary: 'edge-open',
    path: [{ type: 'line', start, end }], profile: [[-overrun, 0], [half, 0], [half - width * .32, depth], [-overrun, depth]] };
}

/**
 * Mill the upper corner from the back of the front. The retained lip has a
 * rear-facing wall where the fingertip can pull. The case must leave the
 * approach above the lip and the space behind it clear in the closed pose.
 */
export function topFingerGrip(
  [w, h]: [number, number], stockThickness: number, length: number, along: number, rearFace: Milling['face'],
  { drop = topFingerGripDefaults.drop, lip = topFingerGripDefaults.lip }: { drop?: number; lip?: number } = {},
): Milling {
  const { minimumLength, minimumEnd, rootRadius } = topFingerGripDefaults;
  const depth = stockThickness - lip, half = drop / 2;
  if (![w,h,stockThickness,length,along,drop,lip].every(Number.isFinite) ||
      stockThickness < 16 || lip < topFingerGripDefaults.lip || depth < 8 ||
      drop < topFingerGripDefaults.drop || h - drop < Math.max(20, stockThickness) ||
      length < minimumLength || along < minimumEnd || w - length - along < minimumEnd - 1e-6)
    throw modelError('MODEL_INVALID', 'Верхний захват за губу не помещается. Проверьте толщину фасада, остаток под карманом и отступы от концов.');

  const overrun = -half - .35;
  // Profile coordinates are inward from the top edge, and depth is from the
  // rear face. The quarter-circle at the root joins the floor and pulling wall.
  const root: Vec2[] = Array.from({ length: 7 }, (_, i) => {
    const angle = i * Math.PI / 12;
    return [half - rootRadius + rootRadius * Math.cos(angle), depth - rootRadius + rootRadius * Math.sin(angle)];
  });
  return {
    id: 'finger-pull', name: 'Верхний фрезерованный захват за губу', face: rearFace, boundary: 'edge-open',
    path: [{ type:'line', start:[along+length,h-half], end:[along,h-half] }],
    profile: [[overrun,0],[half,0],...root,[overrun,depth]],
  };
}
