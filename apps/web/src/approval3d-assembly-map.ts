import { Euler, Quaternion, Vector3 } from 'three';
import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import type { AssemblyReport } from './approval3d-assembly-api';

type Part = ApprovalScene['parts'][number];
type Point = Part['center'];
const vector = (p: Point) => new Vector3(...p);
const rotation = (p: Part) => new Quaternion().setFromEuler(new Euler(...(p.rotation ?? [0, 0, 0]), 'XYZ'));
const close = (x: number, y: number) => Math.abs(x - y) < 1e-6;

export function jointView(scene: ApprovalScene, report: AssemblyReport, index: number) {
  const pos = report.placements[index], check = report.joints?.placements[index];
  if (report.status !== 'review' || !pos || check?.status !== 'matched' ||
      pos.ownerUid !== check.ownerUid || pos.faceUid !== check.faceUid || pos.edgeUid !== check.edgeUid) return;
  const pair = report.pairs.find(p => pos.faceUid === p.faceUid && pos.edgeUid === p.edgeUid);
  const side = scene.parts.find(p => p.id === pair?.faceId), shelf = scene.parts.find(p => p.id === pair?.edgeId);
  if (!pair || !side || !shelf) return;

  // entry и direction измерены в модели. Координаты внутри face и edge локальны для каждой плиты.
  const measurement = check.measurement;
  const { entry, direction, face, edge, secondaryStart } = measurement;
  const sign = pair.faceRole === 'left' ? 1 : -1;
  const turn = rotation(side);
  const inward = new Vector3(sign, 0, 0).applyQuaternion(turn);
  const depth = new Vector3(0, 0, 1).applyQuaternion(turn);
  const up = new Vector3(0, 1, 0).applyQuaternion(turn);
  const fromSide = vector(entry).sub(vector(side.center)), fromShelf = vector(entry).sub(vector(shelf.center));
  const backward = Math.max(vector(side.center).dot(depth) - side.size[2] / 2,
    vector(shelf.center).dot(depth) - shelf.size[2] / 2);
  const forward = Math.min(vector(side.center).dot(depth) + side.size[2] / 2,
    vector(shelf.center).dot(depth) + shelf.size[2] / 2);
  const station = vector(entry).dot(depth);
  const rear = station - backward, front = forward - station;
  const remaining = shelf.size[0] - edge.depthMm;
  if (!close(inward.distanceTo(vector(direction)), 0) || !close(vector(entry).distanceTo(vector(pos.entry)), 0) ||
      !close(fromSide.dot(inward), -side.size[0] / 2) || !close(fromShelf.dot(up), 0) ||
      !close(fromShelf.dot(inward), -shelf.size[0] / 2 - face.depthMm) ||
      !close(side.size[0], face.depthMm) || !close(shelf.size[1], edge.thicknessMm) ||
      !close(front + rear, pair.lengthMm) || !(front > 0 && rear > 0 && remaining > 0)) return;

  const along = (mm: number) => vector(entry).addScaledVector(vector(direction), mm).toArray();
  const seam = along(face.depthMm), finish = along(face.depthMm + edge.depthMm);
  const second = secondaryStart === 'face' ? entry : seam;
  const secondLength = (secondaryStart === 'face' ? face.depthMm : 0) + edge.depthMm;
  const bounds = report.bounds;
  const combined = bounds?.localEnvelope?.combined;
  const mount = combined && bounds?.mounts.find(m => m.uid === pos.ownerUid);
  let outline;
  if (combined && mount) {
    // В проекции на вид спереди учитываем собственный поворот установки вокруг оси.
    const vertical = up.clone().applyQuaternion(new Quaternion(...mount.frame.rotation).invert());
    const { min, max } = combined;
    const heights = [min, max].flatMap(a => [min, max].map(b => vertical.y * a[1] + vertical.z * b[2]));
    outline = { from: min[0], to: max[0], top: -Math.max(...heights), bottom: -Math.min(...heights) };
  }
  const marks = report.placements.flatMap((p, i) => p.faceUid === pos.faceUid && p.edgeUid === pos.edgeUid ?
    [{ index: i, point: p.entry, rear: vector(p.entry).dot(depth) - backward }] : []);
  return { pair, side, shelf, measurement, sign, inward, depth, up, rear, front, remaining, seam, finish,
    second, secondLength, marks, outline, sideY: fromSide.dot(up) };
}

export type JointView = NonNullable<ReturnType<typeof jointView>>;

// Вид снаружи со стороны фасада. У правой боковины перед окажется слева на экране.
export function projectPair(view: JointView, zoom: boolean) {
  const { side, shelf, sign, up, inward, depth, measurement } = view;
  const across = inward.clone().add(depth).normalize().multiplyScalar(sign);
  const toward = depth.clone().sub(inward).normalize();
  const down = toward.multiplyScalar(Math.sin(.42)).addScaledVector(up, -Math.cos(.42));
  const project = (point: Vector3) => ({ x: point.dot(across), y: point.dot(down) });

  function panels(part: Part) {
    const turn = rotation(part);
    const corner = (x: number, y: number, z: number) => project(new Vector3(x, y, z)
      .multiply(vector(part.size)).multiplyScalar(.5).applyQuaternion(turn).add(vector(part.center)));
    const a = corner(-sign, 1, 1), b = corner(-sign, -1, 1), c = corner(sign, 1, 1);
    const d = corner(-sign, 1, -1);
    return [[d, a, c, corner(sign, 1, -1)], [a, b, corner(sign, -1, 1), c], [d, a, b, corner(-sign, -1, -1)]];
  }

  const planes = [...panels(shelf), ...panels(side)];
  const xs = planes.flat().map(p => p.x), ys = planes.flat().map(p => p.y);
  const width = 300, height = 206, margin = 14;
  const scale = Math.min((width - margin * 2) / (Math.max(...xs) - Math.min(...xs)),
    (height - margin * 2) / (Math.max(...ys) - Math.min(...ys))) * (zoom ? 3 : 1);
  const center = zoom ? project(vector(measurement.entry)) : {
    x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2,
  };
  const screen = (p: { x: number; y: number }) =>
    ({ x: width / 2 + (p.x - center.x) * scale, y: height / 2 + (p.y - center.y) * scale });
  const point = (p: Point) => screen(project(vector(p)));
  const faces = planes.map(plane => plane.map(p => screen(p)).map(p => p.x + ',' + p.y).join(' '));
  const marks = view.marks.map(m => ({ ...point(m.point), index: m.index, rear: m.rear }));
  return { width, height, scale, faces, marks, finish: point(view.finish), seam: point(view.seam) };
}
