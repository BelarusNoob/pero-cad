import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Quaternion, Vector3 } from 'three';
import {
  badNative, nativeChild, nativeContour, nativeValue, readNativeArtifact, type NativeNode, type NativePart,
} from '../../packages/web-model/src/native-artifact.js';
import type { Scene, ScenePanel, Segment, Vec2, Vec3 } from '../../packages/web-model/src/spec.js';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.js';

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

function measureCuts(part: NativePart, panel: ScenePanel, thickness: number) {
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
    const through = localThickness === undefined
      ? panel.min[n] + hole.depth === panel.max[n] : hole.depth === localThickness;
    if ((actual.face === null) !== through)
      badNative('Деталь «' + panel.id + '». Не совпадает признак сквозной выборки.');
    if (actual.face && actual.face !== hole.face)
      badNative('Деталь «' + panel.id + '». Изменилась сторона входа выборки.');
    return actual;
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

/** Мировые координаты относятся к плоской панели. Путь гиба и развёртка остаются в локальной системе. */
export function readbackB3d(bytes: Buffer, scene: Scene) {
  if (scene?.units !== 'mm') badNative('Ожидалось задание в миллиметрах.');
  const panels = new Map(scene.panels.map(panel => [panel.id, panel]));
  if (panels.size !== scene.panels.length)
    badNative('В задании повторяется идентификатор панели.');
  verifyB3dParts(bytes, scene);
  const materialCounts = new Map<string, number>();
  for (const { name } of scene.materials) materialCounts.set(name, (materialCounts.get(name) ?? 0) + 1);
  const limitations: string[] = [];
  const parts = Array.from(readNativeArtifact(bytes), ([id, part]) => {
    const panel = panels.get(id);
    if (!panel) return badNative('Для измерения ожидалась панель «' + id + '».');
    const thickness = numberField(part.node, 'Thick');
    const contour = nativeContour(part.node, 'Contour');
    const bend = measureBend(part);
    const cuts = measureCuts(part, panel, thickness);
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
      id, type: numberField(part.node, 'Type'), thickness, cuts,
      worldMatrixColumnMajor: part.world.toArray(),
      segments: bend ? [] : contour.map(segment => worldSegment(part, segment)),
      edges,
      bend, development: bend ? contour : null,
    };
  });
  return { profile: '10.13' as const, verified: true as const, complete: !limitations.length, limitations, parts };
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
