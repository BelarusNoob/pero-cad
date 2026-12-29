import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Quaternion, Vector3 } from 'three';
import { projectedRange, transformPath } from '../../packages/web-model/src/contours.js';
import { framedPanelBounds, geometryBounds } from '../../packages/web-model/src/frames.js';
import {
  badNative, nativeChild, nativeContour, nativeValue, readNativeArtifact, type NativeNode, type NativePart,
} from '../../packages/web-model/src/native-artifact.js';
import type { Scene, ScenePanel, Segment, Vec2, Vec3 } from '../../packages/web-model/src/spec.js';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.js';
import { measureMotions } from './movement.js';

function worldPoint(part: NativePart, [u, v]: Vec2, normal = 0): Vec3 {
  return new Vector3(u, v, normal).applyMatrix4(part.world).toArray();
}

function worldSegment(part: NativePart, segment: Segment) {
  if (segment.type === 'circle') return { ...segment, center: worldPoint(part, segment.center) };
  const ends = { start: worldPoint(part, segment.start), end: worldPoint(part, segment.end) };
  if (segment.type === 'line') return { type: segment.type, ...ends };
  const [u, v] = segment.center;
  return { ...segment, ...ends, center: worldPoint(part, segment.center),
    radius: Math.hypot(segment.start[0] - u, segment.start[1] - v) };
}

function numberField(node: NativeNode, key: string): number {
  const value = nativeValue(node, key);
  if (typeof value !== 'number' || !Number.isFinite(value)) badNative('Не задано число ' + key + '.');
  return value;
}

function measureCut(part: NativePart, cut: NativeNode, thickness: number) {
  const [path] = nativeContour(cut, 'Trajectory');
  if (cut.name !== 'Cut' || nativeValue(cut, 'Sign') !== 'BAZIS_AUTO_CIRCULAR_MILLING_V1' || path.type !== 'circle')
    return badNative('Ожидалась круглая выборка.');
  // Сечение инструмента выходит за пласть. Измеряем только снятый материал.
  let low = thickness, high = 0;
  for (const segment of nativeContour(cut, 'Contour')) {
    if (segment.type !== 'line') return badNative('Некорректное сечение круглой выборки.');
    low = Math.min(low, segment.start[1]);
    high = Math.max(high, segment.start[1]);
  }
  if (low > 0 && high < thickness) badNative('Выборка не выходит на пласть.');
  const face: 'min' | 'max' | null = low > 0 ? 'max' : high < thickness ? 'min' : null;
  const flatFace = nativeChild(part.node, 'Bent') ? null : face;
  return {
    type: 'TFurnCut' as const, face, diameter: path.radius * 2, localCenter: path.center,
    depth: Math.min(thickness, high) - Math.max(0, low),
    entry: flatFace && worldPoint(part, path.center, face === 'min' ? 0 : thickness),
    direction: flatFace && new Vector3(0, 0, face === 'min' ? 1 : -1).transformDirection(part.world).toArray(),
  };
}

function calculatedBendEntry(bend: NonNullable<ReturnType<typeof measureBend>>, [u, v]: Vec2,
  face: 'min' | 'max', thickness: number) {
  // Гипотеза развёртки ядра. В B3D не хранится мировая точка на цилиндре.
  const angle = bend.startDegrees * Math.PI / 180 + u / bend.outerRadius;
  const radius = face === 'min' ? bend.outerRadius : bend.outerRadius - thickness;
  const outward = new Vector3(Math.cos(angle), 0, Math.sin(angle));
  const entry = new Vector3(...bend.center).addScaledVector(outward, radius);
  entry.y += v;
  return { entry: entry.toArray(), direction: outward.multiplyScalar(face === 'min' ? -1 : 1).toArray() };
}

function measureCuts(part: NativePart, panel: ScenePanel, thickness: number, bend: ReturnType<typeof measureBend>) {
  const pending = [...panel.holes];
  const [u, v, n] = panel.plane === 'xy' ? [0, 1, 2] : panel.plane === 'xz' ? [0, 2, 1] : [1, 2, 0];
  const localThickness = panel.bend?.thickness ?? panel.frame?.thickness;
  return (nativeChild(part.node, 'Cuts')?.children ?? []).map(cut => {
    const { localCenter, ...actual } = measureCut(part, cut, thickness);
    // У панели XZ ось V в файле направлена обратно. У гиба центр задан на развёртке.
    const point = new Vector3(...localCenter, 0).applyMatrix4(part.world);
    if (panel.frame) {
      point.sub(new Vector3(...panel.frame.origin)).applyQuaternion(new Quaternion(...panel.frame.rotation).invert());
    } else if (!panel.bend) point.sub(new Vector3(...panel.min));
    const [x, y] = panel.bend ? localCenter : [point.getComponent(u), point.getComponent(v)];
    // Допуск служит для поиска операции по геометрии, сторона проверяется строго.
    const index = pending.findIndex(hole => Math.abs(hole.center[0] - x) <= 0.002 &&
      Math.abs(hole.center[1] - y) <= 0.002 && Math.abs(hole.diameter - actual.diameter) <= 0.002);
    if (index < 0) return badNative('Деталь «' + panel.id + '». Не найдена выборка в задании.');
    const [hole] = pending.splice(index, 1);
    // Контур фрезы выходит за обе пласти при остатке до EPS экспортёра.
    // Дробный сдвиг или отражение меняет последние разряды разности max и min.
    const expectedThickness = localThickness ?? (panel.max[n] - panel.min[n]);
    const through = Math.abs(expectedThickness - hole.depth) <= 1e-6;
    if ((actual.face === null) !== through)
      badNative('Деталь «' + panel.id + '». Не совпадает признак сквозной выборки.');
    if (actual.face && actual.face !== hole.face)
      badNative('Деталь «' + panel.id + '». Изменилась сторона входа выборки.');
    const calculated = bend && actual.face ? calculatedBendEntry(bend, localCenter, actual.face, thickness) : null;
    return { ...actual, developmentCenter: bend ? localCenter : null, calculated };
  });
}

function measureEdges(node: NativeNode, contour: Segment[]) {
  // В поле Elem все кольца пронумерованы подряд в порядке записи.
  let contourIndex = 0, first = 0;
  const locations = contour.map((segment, i) => {
    const location = { contourIndex, segmentIndex: i - first };
    const origin = contour[first];
    if (segment.type === 'circle' || (origin.type !== 'circle' &&
        Math.hypot(segment.end[0] - origin.start[0], segment.end[1] - origin.start[1]) <= 1e-6)) {
      first = i + 1;
      contourIndex++;
    }
    return location;
  });
  return (nativeChild(node, 'Butts')?.children ?? []).map(band => {
    const nativeIndex = numberField(band, 'Elem'), material = nativeValue(band, 'Mat');
    if (typeof material !== 'string' || !locations[nativeIndex]) return badNative('Неверная запись кромки.');
    return {
      ...locations[nativeIndex], nativeIndex, material, thickness: numberField(band, 'Thick'),
      width: nativeChild(band, 'Width') ? numberField(band, 'Width') : null,
    };
  });
}

function measureBend(part: NativePart) {
  if (!nativeChild(part.node, 'Bent')) return null;
  const path = nativeContour(part.node, 'BentContour');
  const first = path[0];
  if (first.type !== 'arc') return badNative('Отсутствует начальная дуга гиба.');
  const [x, z] = first.center;
  const angle = ([u, v]: Vec2) => Math.atan2(v - z, u - x) * 180 / Math.PI;
  let arcDegrees = 0;
  for (const segment of path) {
    if (segment.type !== 'arc') return badNative('Ожидалась дуга гиба.');
    arcDegrees += (angle(segment.end) - angle(segment.start) + 360) % 360;
  }
  return {
    center: new Vector3(x, 0, z).applyMatrix4(part.world).toArray(),
    outerRadius: Math.hypot(first.start[0] - x, first.start[1] - z),
    startDegrees: (angle(first.start) + 360) % 360, arcDegrees, path,
  };
}

function bendBounds(part: NativePart, bend: NonNullable<ReturnType<typeof measureBend>>,
  development: Segment[], thickness: number) {
  const scale = (bend.outerRadius - thickness) / bend.outerRadius;
  if (!(scale > 0)) return badNative('Недопустимый внутренний радиус гиба.');
  const min: Vec3 = [0, 0, 0], max: Vec3 = [0, 0, 0];
  const matrix = part.world.elements;
  for (let i = 0; i < 3; i++) {
    // В проекции учитываются торцы и экстремумы внутри дуг. Внутренний путь
    // подобен наружному относительно оси гиба, высота берётся с развёртки.
    const [low, high] = projectedRange(bend.path, [matrix[i], matrix[8 + i]]);
    const [bottom, top] = projectedRange(development, [0, matrix[4 + i]]);
    min[i] = matrix[12 + i] + Math.min(low, low * scale) + bottom;
    max[i] = matrix[12 + i] + Math.max(high, high * scale) + top;
  }
  return { min, max };
}

function verifyPanelFrame(panel: ScenePanel, part: NativePart) {
  if (!panel.frame) return;
  const { origin, rotation } = panel.frame;
  if (!worldPoint(part, [0, 0]).every((value, i) => Math.abs(value - origin[i]) <= 0.002))
    badNative('Деталь «' + panel.id + '». Изменилось начало локальной системы координат.');
  // Сравниваем базис в мире. Кватернионы q и −q задают один и тот же поворот.
  const expected = new Quaternion(...rotation);
  for (let i = 0; i < 3; i++) {
    const axis = new Vector3().setComponent(i, 1).applyQuaternion(expected);
    const actual = new Vector3().setFromMatrixColumn(part.world, i);
    if (axis.distanceTo(actual) > 1e-7) badNative('Деталь «' + panel.id + '». Изменились локальные оси.');
  }
}

function verifyBounds(expected: Scene['bounds'] & { id: string }, measured: Scene['bounds']) {
  for (const bound of ['min', 'max'] as const) {
    if (!measured[bound].every((value, i) => Math.abs(value - expected[bound][i]) <= 0.002))
      badNative('Деталь «' + expected.id + '». Не совпадают мировые габариты.');
  }
}

function worldFrame(part: NativePart, center: Vec2 = [0, 0]) {
  const origin = worldPoint(part, center);
  const rotation = new Quaternion().setFromRotationMatrix(part.world).normalize().toArray();
  return { origin, rotation };
}

function measureTurned(part: NativePart) {
  const [trajectory] = nativeContour(part.node, 'Trajectory');
  if (trajectory.type !== 'circle') return badNative('Ожидалась окружность вращения.');
  // В TFurnTrajectory координата сечения X отсчитывается от траектории к оси.
  const profile = transformPath(nativeContour(part.node, 'Contour'),
    ([x, height]) => [trajectory.radius - x, height], true);
  const frame = worldFrame(part, trajectory.center);
  const axis = new Vector3(0, 0, 1).transformDirection(part.world).toArray();
  const { min, max } = geometryBounds({ kind: 'turned', profile }, frame);
  const [, outerRadius] = projectedRange(profile, [1, 0]);
  return { origin: frame.origin, axis, profile, outerRadius, min, max };
}

/** Мировые координаты деталей. Путь гиба, развёртка и профиль точения остаются в локальной системе. */
export function readbackB3d(bytes: Buffer, scene: Scene) {
  if (scene?.units !== 'mm') badNative('Ожидалось задание в миллиметрах.');
  const panels = new Map(scene.panels.map(panel => [panel.id, panel]));
  const solids = new Map(scene.solids?.map(solid => [solid.id, solid]));
  if (panels.size !== scene.panels.length || solids.size !== (scene.solids?.length ?? 0) ||
      scene.panels.some(panel => solids.has(panel.id)))
    badNative('В задании повторяется идентификатор детали.');
  verifyB3dParts(bytes, scene);
  const materialCounts = new Map<string, number>();
  for (const { name } of scene.materials) materialCounts.set(name, (materialCounts.get(name) ?? 0) + 1);
  const limitations: string[] = [];
  const parts = Array.from(readNativeArtifact(bytes), ([id, part]) => {
    const base = { id, type: numberField(part.node, 'Type'), worldMatrixColumnMajor: part.world.toArray() };
    if (part.kind === 'solid') {
      const solid = solids.get(id);
      if (!solid || base.type !== 2001) return badNative('Для измерения ожидалось тело вращения «' + id + '».');
      const turned = measureTurned(part);
      verifyBounds(solid, turned);
      return { ...base, turned, bounds: { min: turned.min, max: turned.max }, thickness: null, cuts: [], segments: [], edges: [],
        bend: null, development: null };
    }
    const panel = panels.get(id);
    if (!panel) return badNative('Для измерения ожидалась панель «' + id + '».');
    verifyPanelFrame(panel, part);
    const thickness = numberField(part.node, 'Thick');
    const contour = nativeContour(part.node, 'Contour');
    const bend = measureBend(part);
    const bounds = bend ? bendBounds(part, bend, contour, thickness)
      : framedPanelBounds([contour], thickness, worldFrame(part));
    verifyBounds(panel, bounds);
    const cuts = measureCuts(part, panel, thickness, bend);
    const edges = measureEdges(part.node, contour);
    for (const name of new Set(edges.map(edge => edge.material))) {
      if ((materialCounts.get(name) ?? 0) > 1)
        limitations.push('Деталь «' + id + '». У кромки «' + name +
          '» несколько одноимённых материалов. В B3D не записаны идентификатор и цвет кромки.');
    }
    if (bend && cuts.length)
      limitations.push('Деталь «' + id + '». Мировые координаты выборок на гнутой панели не измерены.');
    if (cuts.some(cut => !cut.face)) limitations.push('Деталь «' + id + '». Неизвестна сторона входа сквозной выборки.');
    return {
      ...base, bounds, turned: null, thickness, cuts,
      segments: bend ? [] : contour.map(segment => worldSegment(part, segment)),
      edges,
      bend, development: bend ? contour : null,
    };
  });
  return { profile: '10.13' as const, verified: true as const, complete: !limitations.length, limitations, parts,
    ...measureMotions(bytes, scene) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [source, file] = process.argv.slice(2);
    if (!source || !file || process.argv.length !== 4)
      throw new Error('Укажите файл задания JSON и файл результата B3D.');
    const scene: Scene = JSON.parse(readFileSync(source, 'utf8').replace(/^\uFEFF/u, ''));
    console.log(JSON.stringify(readbackB3d(readFileSync(file), scene)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
