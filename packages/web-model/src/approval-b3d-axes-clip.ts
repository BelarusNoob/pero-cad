import { framePoint } from './frames.js';
import type { Frame, Vec3 } from './spec.js';

export type Panel = Frame & { uid: number; min: Vec3; max: Vec3; processed: boolean };
export type Stock = { panel: Panel; adjusted: [number, number][] };
export type Axis = { ownerUid: number; index: number; diameter: number; mode: number; start: Vec3; end: Vec3 };
type Interval = { entry: Vec3; exit: Vec3; length: number };
export type Hit = Interval & {
  panelUid: number; ownerUid: number; index: number;
  kind: 'touch' | 'crossing' | 'uncertain'; through?: boolean;
};

// Миллиметры. Первый допуск компенсирует округление при поворотах, второй
// отделяет микроскопическое вхождение от уверенного пересечения.
export const roundoff = 1e-8;
export const minimumTravel = 1e-4;

function local({ origin: [x, y, z], rotation: [a, b, c, w] }: Panel, p: Vec3): Vec3 {
  return framePoint({ origin: [0, 0, 0], rotation: [-a, -b, -c, w] }, [p[0] - x, p[1] - y, p[2] - z]);
}

export function clipAxis({ panel, adjusted }: Stock, axis: Axis): Hit | undefined {
  const { min, max } = panel;
  const start = local(panel, axis.start), end = local(panel, axis.end);
  const delta = end.map((n, i) => n - start[i]);
  const travel = Math.hypot(...delta);
  // Пересекаем диапазон параметра конечного отрезка с каждой парой плоскостей.
  let lo = 0, hi = 1;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(delta[i]) <= roundoff) {
      if (start[i] < min[i] - roundoff || start[i] > max[i] + roundoff) return;
      continue;
    }
    const a = (min[i] - start[i]) / delta[i], b = (max[i] - start[i]) / delta[i];
    lo = Math.max(lo, Math.min(a, b));
    hi = Math.min(hi, Math.max(a, b));
    if ((lo - hi) * travel > roundoff) return;
  }
  const point = (t: number) => start.map((n, i) => {
    const p = n + t * delta[i];
    return Math.abs(p - min[i]) <= roundoff ? min[i] : Math.abs(p - max[i]) <= roundoff ? max[i] : p;
  }) as Vec3;
  const key = { ownerUid: axis.ownerUid, index: axis.index, panelUid: panel.uid };
  const length = (hi - lo) * travel;
  // Если сама поправка контура могла сдвинуть границу за конец оси,
  // уверенного касания либо прохода через эту грань нет.
  const atCorrection = (p: Vec3) => adjusted.some(([i, face]) => Math.abs(p[i] - face) <= roundoff);
  if (length <= roundoff) {
    const entry = point(Math.max(0, Math.min(1, (lo + hi) / 2)));
    return { ...key, kind: atCorrection(entry) ? 'uncertain' : 'touch', entry, exit: entry, length: 0 };
  }
  const entry = point(lo), exit = point(hi);
  const segment = { ...key, entry, exit, length };
  const uncertain = { ...segment, kind: 'uncertain' as const };
  if (length <= minimumTravel || atCorrection(start) || atCorrection(end)) return uncertain;

  // Однозначный заход с пласти или торца требует одной нормали к грани,
  // свободного места для радиуса и хотя бы одного конца на границе.
  const along = delta.findIndex(d => Math.abs(d) > roundoff);
  for (let i = 0; i < 3; i++) {
    if (i === along) continue;
    const clearance = Math.min(entry[i] - min[i], max[i] - entry[i], exit[i] - min[i], max[i] - exit[i]);
    if (Math.abs(delta[i]) > roundoff || clearance <= axis.diameter / 2 + roundoff) return uncertain;
  }
  const from = delta[along] > 0 ? min[along] : max[along];
  const to = delta[along] > 0 ? max[along] : min[along];
  const inFace = entry[along] === from, outFace = exit[along] === to;
  if ((!inFace && !outFace) || (!inFace && Math.abs(entry[along] - from) <= minimumTravel) ||
      (!outFace && Math.abs(exit[along] - to) <= minimumTravel)) return uncertain;
  return { ...segment, kind: 'crossing', through: inFace && outFace };
}
