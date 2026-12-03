import type { B3dMeshBudget, B3dMeshGeometry } from './b3d-triangle-mesh.js';
import { distance, projectedRange } from './contours.js';
import { framePoint } from './frames.js';
import { badNative, nativeContour, nativeValue, type NativeNode } from './native-artifact.js';
import type { Frame, Vec2, Vec3 } from './spec.js';

const limitMm = 1_000_000;
const circleSagMm = 0.025;
const metres = 0.001;
const maxCircleSegments = 16_384;
const bytesPerSegment = 24;

function measured(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= limitMm;
}

export function readB3dReferenceCurves(node: NativeNode, frame: Frame,
  budget: Pick<B3dMeshBudget, 'edgeSegments' | 'bytes'>): Pick<B3dMeshGeometry, 'edges' | 'boundsMm'> {
  const type = nativeValue(node, 'Type');
  if (type !== 2002 && type !== 8100) return badNative('неподдерживаемая запись вспомогательного контура.');
  const lineCount = type === 2002 ? 8 : 4;
  const circleCount = type === 8100 ? 1 : 0;
  const block = nativeValue(node, 'Contour');
  // В подтверждённых записях после отрезков и окружности нет дополнительных данных.
  if (!Buffer.isBuffer(block) || block.length !== 4 + lineCount * 33 + circleCount * 25)
    return badNative('некорректный размер контура ' + type + '.');
  const curves = nativeContour(node, 'Contour', lineCount + circleCount);
  const lines = curves.slice(0, lineCount);
  const circle = circleCount ? curves[lineCount] : undefined;
  if (curves.length !== lineCount + circleCount || !lines.every(curve => curve.type === 'line') ||
      lines.some(({ start, end }) => !start.every(measured) || !end.every(measured) || distance(start, end) === 0) ||
      (circleCount && (!circle || circle.type !== 'circle' || !circle.center.every(measured) ||
        !measured(circle.radius) || circle.radius <= 0))) return badNative('неподдерживаемый участок контура ' + type + '.');

  const rotationLength = Math.hypot(...frame.rotation);
  if (!frame.origin.every(measured) || !Number.isFinite(rotationLength) || Math.abs(rotationLength - 1) > 1e-6)
    return badNative('некорректное положение вспомогательного контура.');
  const zero: Frame = { origin: [0, 0, 0], rotation: frame.rotation };
  const x = framePoint(zero, [1, 0, 0]), y = framePoint(zero, [0, 1, 0]);
  const min: Vec3 = [0, 0, 0], max: Vec3 = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const [low, high] = projectedRange(curves, [x[axis], y[axis]]);
    min[axis] = low + frame.origin[axis];
    max[axis] = high + frame.origin[axis];
  }
  if (!min.every(measured) || !max.every(measured) || min.every((low, axis) => low >= max[axis]))
    return badNative('некорректные габариты вспомогательного контура.');

  const sampledCircle = circle?.type === 'circle' ? circle : undefined;
  const steps = sampledCircle ? Math.max(12, Math.ceil(Math.PI / Math.acos(1 -
    Math.min(circleSagMm, sampledCircle.radius / 8) / sampledCircle.radius))) : 0;
  const count = lineCount + steps, bytes = count * bytesPerSegment;
  if (steps > maxCircleSegments ||
      ![budget.edgeSegments, budget.bytes].every(value => Number.isSafeInteger(value) && value >= 0) ||
      count > budget.edgeSegments || bytes > budget.bytes) return badNative('превышен лимит вспомогательных контуров B3D.');

  const edges = new Float32Array(count * 6);
  let at = 0;
  function writeSegment(a: Vec2, b: Vec2) {
    const ax = Math.fround(a[0] * metres), ay = Math.fround(a[1] * metres);
    const bx = Math.fround(b[0] * metres), by = Math.fround(b[1] * metres);
    if (ax === bx && ay === by) badNative('нулевой участок вспомогательного контура.');
    edges.set([ax, ay, 0, bx, by, 0], at);
    at += 6;
  }
  for (const { start, end } of lines) writeSegment(start, end);
  if (sampledCircle) {
    const { center: [x, y], radius } = sampledCircle;
    const first: Vec2 = [x + radius, y];
    let previous = first;
    for (let step = 1; step <= steps; step++) {
      const angle = 2 * Math.PI * step / steps;
      const next: Vec2 = step === steps ? first : [x + radius * Math.cos(angle), y + radius * Math.sin(angle)];
      writeSegment(previous, next);
      previous = next;
    }
  }
  budget.edgeSegments -= count;
  budget.bytes -= bytes;
  return { edges, boundsMm: { min, max } };
}
