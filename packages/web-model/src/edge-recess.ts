import type { Milling, Vec2 } from './spec.js';

export type RecessEdge = 'left' | 'right' | 'top' | 'bottom';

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
