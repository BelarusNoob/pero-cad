import { modelError } from './spec.js';

/** Place measured centres within the existing bead count, without compressing the physical inserts. */
export function anchoredLightPositions(levels: readonly number[], count: number, height: number, diameter: number) {
  const lights = [...new Set(levels)].map(fraction => fraction * height).sort((a, b) => a - b);
  const positions = Array.from({ length: count }, (_, i) => (i + .5) * height / count);
  if (!lights.length) return { positions, illuminated: new Set<number>() };
  type Step = { i: number; cost: number; previous?: Step };
  const eps = .001, radius = diameter / 2;
  let steps: Step[] = [{ i: -1, cost: 0 }];
  let last = -radius;
  for (const heightMm of lights) {
    const next: Step[] = [];
    for (let i = 0; i < count; i++) {
      if (height - radius - heightMm + eps < (count - 1 - i) * diameter) continue;
      let best: Step | undefined;
      for (const prior of steps) {
        if (prior.i >= i || heightMm - last + eps < (i - prior.i) * diameter) continue;
        if (!best || prior.cost < best.cost) best = prior;
      }
      if (best) next.push({ i, cost: best.cost + (positions[i] - heightMm) ** 2, previous: best });
    }
    if (!next.length) throw modelError('MODEL_INVALID',
      'Измеренные положения световых шаров несовместимы с высотой, количеством и диаметром вставок.');
    steps = next;
    last = heightMm;
  }
  const anchors = [{ i: count, y: height + radius }];
  let step = steps.sort((a, b) => a.cost - b.cost)[0];
  for (let i = lights.length - 1; i >= 0; i--) {
    anchors.push({ i: step.i, y: lights[i] });
    step = step.previous!;
  }
  const illuminated = new Set(anchors.slice(1).map(anchor => anchor.i));
  anchors.push({ i: -1, y: -radius });
  anchors.reverse();
  for (let j = 1; j < anchors.length; j++) {
    const { i: start, y: low } = anchors[j - 1], { i: end, y: high } = anchors[j];
    for (let i = Math.max(0, start); i < end; i++)
      positions[i] = low + (high - low) * (i - start) / (end - start);
  }
  return { positions, illuminated };
}
