import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { measurementParts } from '../../../../scripts/approval3d/geometry-controls.mjs';
import type { RunnerMeasurement, RunnerTemplate } from './approval3d-runner-types.js';

type Part = ApprovalScene['parts'][number];
type Slide = Extract<ApprovalScene['motions'][number], { kind: 'slide' }>;
type Solid = Part & { min: readonly number[]; max: readonly number[] };
const mm = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 6, useGrouping: false }).format;
// Погрешность арифметики координат, не монтажный допуск.
const epsilon = 1e-8;
const same = (a: number, b: number) => Math.abs(a - b) <= epsilon;
const covers = (p: Solid, axis: number, lo: number, hi: number) =>
  p.min[axis] <= lo + epsilon && p.max[axis] >= hi - epsilon;
const overlaps = (p: Solid, axis: number, lo: number, hi: number) =>
  p.min[axis] < hi - epsilon && p.max[axis] > lo + epsilon;

function panel(p: Solid | undefined, axis: number, motion?: string): p is Solid {
  if (!p || p.motion !== motion || p.role || p.rotation?.some(v => v !== 0)
      || (p.shape && p.shape !== 'box') || !p.grain) return false;
  const grain = 'xyz'.indexOf(p.grain);
  const shortest = Math.min(...p.size);
  return p.size.findIndex((length, i) => i !== grain && length === shortest) === axis;
}

function solids(scene: ApprovalScene) {
  // Та же проверка материалов, движения, уникальности и контуров, что у контрольных размеров.
  const { parts } = measurementParts(scene);
  return new Map(scene.parts.map(p => [p.id, { ...p, ...parts.get(p.id)!.box }]));
}

function opening(parts: Map<string, Solid>, id: string, runner: RunnerTemplate, reject: (s: string) => void) {
  const match = /^(.+)\.s([1-9]\d*)\.r[1-9]\d*$/u.exec(id);
  const face = parts.get(id + '.face');
  if (!match || !panel(face, 2, id)) {
    reject('Проверьте принадлежность фасада и направление толщины');
    return;
  }
  const [, cabinet, section] = match;
  const left = parts.get(cabinet + (section === '1' ? '.left' : '.s' + section + '.divider'));
  const right = parts.get(cabinet + '.s' + (Number(section) + 1) + '.divider') ?? parts.get(cabinet + '.right');
  const base = parts.get(cabinet + '.base');
  const top = parts.get(cabinet + '.top');
  const rear = parts.get(cabinet + '.back');
  if (!panel(left, 0) || !panel(right, 0) || !panel(base, 1) || !panel(top, 1) || !panel(rear, 2)) {
    reject('Нужны две прямые опоры, дно, крышка и задняя стенка одного корпуса');
    return;
  }
  const x = left.max[0], end = right.min[0], z = left.max[2];
  const width = end - x;
  const low = base.max[1], high = top.min[1];
  // Границы вкладного короба из построения №288. Между ящиками нет горизонтальной плиты.
  const b = Math.max(low, face.min[1] + 14.5), t = Math.min(high, face.max[1] - 14.5);
  const y = b + runner.baseOffsetYMm;
  // Для строгой границы запас должен превышать погрешность вычисления проёма.
  if (width - runner.minWidthExclusiveMm <= epsilon)
    reject('Ширина проёма ' + mm(width) + ' мм, нужно больше ' + mm(runner.minWidthExclusiveMm) + ' мм');
  if (!same(right.max[2], z) || !same(face.min[2], z + runner.facadeOffsetZMm)
      || face.size[2] !== runner.facadeThicknessMm || !covers(face, 0, x, end))
    reject('Проверьте ширину и толщину фасада и отступ от передних торцов обеих опор');
  if (!covers(rear, 0, x, end) || !covers(rear, 1, low, high)
      || ![base, top].every(p => covers(p, 0, x, end) && covers(p, 2, rear.max[2], z)))
    reject('Проверьте границы дна, крышки и задней стенки корпуса');
  const thickness = [left.size[0], right.size[0]] as [number, number];
  if (!thickness.every(v => runner.supportThicknessMm.includes(v)))
    reject('Толщина опор ' + thickness.map(mm).join(' и ') + ' мм, нужна ' + runner.supportThicknessMm.map(mm).join(' или ') + ' мм');
  if (![left, right].every(p => covers(p, 1, low, high)))
    reject('Опоры не перекрывают рабочую высоту проёма');
  if (![left, right].every(p => same(p.min[2], rear.max[2])))
    reject('Проверьте примыкание задней стенки к опорам');
  const limit = t - y - runner.reservedAboveWallMm;
  if (y + runner.meshMinY < b - epsilon || limit < runner.meshMaxY - epsilon)
    reject('Рабочая высота ' + mm(t - b) + ' мм, нужно не менее '
      + mm(runner.baseOffsetYMm + runner.meshMaxY + runner.reservedAboveWallMm) + ' мм');
  if (runner.box.heightMm !== undefined && runner.box.heightMm > limit + epsilon)
    reject('Задана высота боковины ' + mm(runner.box.heightMm) + ' мм, доступно ' + mm(limit) + ' мм');

  // До ближайшего препятствия, включая нижнюю выступающую часть пары и оба боковых зазора.
  const height = runner.box.heightMm ?? parts.get(id + '.left')?.size[1] ?? limit;
  const roof = y + Math.max(runner.meshMaxY, height);
  let depth = Math.min(z - rear.max[2], left.size[2], right.size[2]);
  for (const p of parts.values()) {
    if (p.motion === id || p === left || p === right || !overlaps(p, 1, y + runner.meshMinY, roof)) continue;
    if (!p.motion && [left, right].some(s => overlaps(p, 0, s.min[0], s.max[0]) && overlaps(p, 2, s.min[2], s.max[2])))
      reject('Другая деталь пересекает опору');
    if (!p.motion && (same(p.max[0], x) || same(p.min[0], end)) && overlaps(p, 2, z + runner.meshMinZ, z))
      reject('Нельзя однозначно определить опоры');
    if (!overlaps(p, 0, x, end) || p.min[2] >= z) continue;
    depth = Math.min(depth, Math.max(0, z - p.max[2]));
  }
  if (depth < runner.physicalDepthMm - epsilon)
    reject('Свободная глубина ' + mm(depth) + ' мм, требуется не менее ' + mm(runner.physicalDepthMm) + ' мм');
  else if (![left, right].every(p => covers(p, 2, z + runner.meshMinZ, z)))
    reject('Опоры не перекрывают рабочую глубину направляющих');
  return { left, right, rear, face, x, end, z, y, b, t, depth, width, thickness, limit };
}

function measure(parts: Map<string, Solid>, motion: Slide, runner: RunnerTemplate,
  gap: NonNullable<ReturnType<typeof opening>>, reject: (s: string) => void): RunnerMeasurement | undefined {
  const { id, delta } = motion;
  const { left, right, rear, face, x, end, z, y, b, t, depth, width, thickness, limit } = gap;
  const { gapMm, riseMm, wallMm, bottomMm, depthMm, travelMm, heightMm } = runner.box;
  const l = parts.get(id + '.left'), r = parts.get(id + '.right');
  const floor = parts.get(id + '.bottom'), back = parts.get(id + '.back');
  if (!panel(l, 0, id) || !panel(r, 0, id) || !panel(floor, 1, id) || !panel(back, 2, id)
      || parts.has(id + '.front') || runner.box.bottom !== 'insetRear') {
    reject('Проверьте состав, форму и оси панелей короба с вкладным дном');
    return;
  }
  if (delta[0] !== 0 || delta[1] !== 0 || delta[2] !== travelMm)
    reject('Нужен ход вперёд на ' + mm(travelMm) + ' мм');
  const h = l.size[1];
  if (h < runner.meshMaxY)
    reject('Высота боковины ' + mm(h) + ' мм, требуется не менее ' + mm(runner.meshMaxY) + ' мм');
  if (h > limit + epsilon || (heightMm !== undefined && !same(h, heightMm)))
    reject('Высота стенки не соответствует замеру или проёму');
  const frontZ = face.min[2], rearZ = frontZ - depthMm;
  if (!same(l.min[0], x + gapMm) || !same(r.max[0], end - gapMm)
      || ![l, r].every(p => p.size[0] === wallMm && same(p.min[1], y) && same(p.max[1], y + h)
        && same(p.min[2], rearZ) && same(p.max[2], frontZ)))
    reject('Проверьте боковые зазоры, толщину и примыкание стенок к фасаду');
  if (![floor, back].every(p => same(p.min[0], l.max[0]) && same(p.max[0], r.min[0]) && same(p.min[1], y + riseMm))
      || back.size[2] !== wallMm || !same(back.min[2], rearZ) || !same(back.max[1], y + h)
      || floor.size[1] !== bottomMm || !same(floor.min[2], back.max[2]) || !same(floor.max[2], frontZ))
    reject('Проверьте толщины, подъём дна и стыки с фасадом и задней стенкой');
  const members = [l, r, back, floor, face];
  const fittings: Solid[] = [];
  for (const p of parts.values()) {
    if (p.motion !== id || members.includes(p)) continue;
    fittings.push(p);
    const suffix = p.id.slice(id.length);
    const trim = /^\.(?:frame\.(?:left|right|bottom|top)|diamond)$/u.test(suffix);
    const handle = p.role === 'handle' && /^\.(?:second\.)?handle(?:\.(?:stem|lip|post-?1))?$/u.test(suffix);
    if (!p.id.startsWith(id + '.') || (!trim && !handle) || p.min[2] < face.max[2] - epsilon) {
      reject('Проверьте состав подвижной группы и положение ручки');
      return;
    }
  }
  // От наружной плоскости фасада до ручки должен быть непрерывный ряд контактов
  // по Z через рамку, стойки или основание кнопки. Проверяем огибающие, без расчёта крепежа.
  const attached = [face];
  for (const p of fittings.sort((a, b) => a.min[2] - b.min[2])) {
    if (!attached.some(s => same(s.max[2], p.min[2])
        && overlaps(p, 0, s.min[0], s.max[0]) && overlaps(p, 1, s.min[1], s.max[1]))) {
      reject('Проверьте примыкание ручки и накладок к фасаду');
      return;
    }
    attached.push(p);
  }
  return {
    motionId: id, leftSupportId: left.id, rightSupportId: right.id, rearId: rear.id,
    facadeId: face.id, origin: [x, y, z], workingBottomMm: b, workingTopMm: t,
    widthMm: width, depthMm: depth, wallHeightMm: h, supportThicknessMm: thickness,
    proposedClipOffsetZMm: runner.clipAdjustmentZMm,
  };
}

// Непрерывная огибающая вдоль хода. Внутренние контакты одной группы проверены отдельно.
// Поворот створок проверяет штатный расчёт сцены, здесь учитываем их закрытое положение.
function clearTravel(parts: Map<string, Solid>, slideIds: Set<string>, m: RunnerMeasurement, runner: RunnerTemplate) {
  const [x, y, z] = m.origin;
  const travel = runner.box.travelMm;
  const swept = [...parts.values()].filter(p => p.motion === m.motionId).map(p => ({
    min: p.min, max: [p.max[0], p.max[1], p.max[2] + travel],
  }));
  swept.push({
    min: [x, y + runner.meshMinY, z + runner.meshMinZ],
    max: [x + m.widthMm, y + runner.meshMaxY, z + runner.clipAdjustmentZMm + travel],
  });
  for (const p of parts.values()) {
    if (p.motion === m.motionId) continue;
    const shift = p.motion && slideIds.has(p.motion) ? travel : 0;
    if (swept.some(s => overlaps(p, 0, s.min[0], s.max[0]) && overlaps(p, 1, s.min[1], s.max[1])
      && overlaps(p, 2, s.min[2] - shift, s.max[2]))) return false;
  }
  return true;
}

function inspectOpenings(scene: ApprovalScene, runner: RunnerTemplate, trialFailed: boolean) {
  const parts = solids(scene);
  const issues: string[] = [];
  const measurements: RunnerMeasurement[] = [];
  const slides = scene.motions.filter(m => m.kind === 'slide');
  const slideIds = new Set(slides.map(m => m.id));
  if (!slides.length) issues.push('В этой редакции нет выдвижных ящиков');
  if (scene.parts.some(p => /\.s\d+\.r\d+\.(?:bottom|left|right|back|front)$/u.test(p.id)
      && (!p.motion || !slideIds.has(p.motion) || !p.id.startsWith(p.motion + '.'))))
    issues.push('Проверьте принадлежность панелей короба к выдвижным группам');
  scene.motions.forEach((motion, i) => {
    if (motion.kind !== 'slide') return;
    // Просмотр сохраняет порядковый номер среди всех движений даже после перестановки записей.
    const stated = Number(/^Ящик ([1-9]\d*)$/u.exec(motion.name)?.[1]);
    const number = stated <= scene.motions.length ? stated : i + 1;
    const reject = (s: string) => issues.push('Ящик ' + number + '. ' + s);
    const gap = opening(parts, motion.id, runner, reject);
    if (!gap || trialFailed) return;
    const current = measure(parts, motion, runner, gap, reject);
    if (!current) return;
    if (!clearTravel(parts, slideIds, current, runner)) reject('Другие детали попадают в зону выдвижения');
    measurements.push(current);
  });
  return { measurements, issues };
}

export function measureRunnerFit(scene: ApprovalScene, runner: RunnerTemplate) {
  return inspectOpenings(scene, runner, false);
}

// Если штатное построение не состоялось, исходные опоры годятся только для объяснения отказа.
export function explainRunnerFailure(scene: ApprovalScene, runner: RunnerTemplate) {
  return inspectOpenings(scene, runner, true).issues;
}
