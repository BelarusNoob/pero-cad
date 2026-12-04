import * as T from 'three';
import type { SceneAuxiliaryObject } from './types';

interface Guide {
  origin: T.Vector3;
  direction: T.Vector3;
}

function writeClippedGuide(guide: Guide, planes: readonly T.Plane[], vertices: T.BufferAttribute, offset: number) {
  const { origin, direction } = guide;
  let start = -Infinity;
  let end = Infinity;
  for (const plane of planes) {
    // Для каждой плоскости внутри кадра должно выполняться distance + rate * t >= 0.
    const distance = plane.distanceToPoint(origin);
    const rate = plane.normal.dot(direction);
    if (Math.abs(rate) <= 1e-12) {
      if (distance < 0) return false;
      continue;
    }
    const intersection = -distance / rate;
    if (rate > 0) start = Math.max(start, intersection);
    else end = Math.min(end, intersection);
    if (start >= end) return false;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  vertices.setXYZ(offset, origin.x + direction.x * start, origin.y + direction.y * start, origin.z + direction.z * start);
  vertices.setXYZ(offset + 1, origin.x + direction.x * end, origin.y + direction.y * end, origin.z + direction.z * end);
  return true;
}

export function createViewerAuxiliary(objects: readonly SceneAuxiliaryObject[], depthSign: number, initialColor: string) {
  let color = initialColor;
  const group = new T.Group();
  group.name = 'viewer-auxiliary';
  const pointPositions: number[] = [];
  const guides: Guide[] = [];
  for (const object of objects) {
    const [x, y, z] = object.positionMm;
    if (object.kind === 'point') pointPositions.push(x * .001, y * .001, z * .001 * depthSign);
    else {
      const [dx, dy, dz] = object.direction;
      guides.push({
        origin: new T.Vector3(x * .001, y * .001, z * .001 * depthSign),
        direction: new T.Vector3(dx, dy, dz * depthSign),
      });
    }
  }

  const points = pointPositions.length ? new T.Points(
    new T.BufferGeometry().setAttribute('position', new T.Float32BufferAttribute(pointPositions, 3)),
    new T.PointsMaterial({ color, size: 8, sizeAttenuation: false, toneMapped: false, depthWrite: false }),
  ) : undefined;
  const vertices = guides.length ? new T.BufferAttribute(new Float32Array(guides.length * 6), 3).setUsage(T.DynamicDrawUsage) : undefined;
  const lines = vertices ? new T.LineSegments(
    new T.BufferGeometry().setAttribute('position', vertices),
    new T.LineBasicMaterial({ color, toneMapped: false, depthWrite: false }),
  ) : undefined;
  if (points) group.add(points);
  if (lines) {
    // Вершины уже обрезаны по камере и меняются при её перемещении.
    lines.frustumCulled = false;
    lines.geometry.setDrawRange(0, 0);
    group.add(lines);
  }
  group.traverse(object => { object.matrixAutoUpdate = false; });

  const projection = new T.Matrix4();
  const frustum = new T.Frustum();
  let previousProjection: T.Matrix4 | undefined;
  return {
    group,
    update(camera: T.Camera, nextColor: string) {
      if (color !== nextColor) {
        color = nextColor;
        points?.material.color.set(color);
        lines?.material.color.set(color);
      }
      if (!lines || !vertices) return;
      camera.updateWorldMatrix(true, false);
      projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      if (previousProjection?.equals(projection)) return;
      if (!previousProjection) previousProjection = new T.Matrix4();
      previousProjection.copy(projection);
      frustum.setFromProjectionMatrix(projection, camera.coordinateSystem);
      let count = 0;
      for (const guide of guides) {
        if (writeClippedGuide(guide, frustum.planes, vertices, count)) count += 2;
      }
      lines.geometry.setDrawRange(0, count);
      if (count) {
        vertices.clearUpdateRanges();
        vertices.addUpdateRange(0, count * 3);
        vertices.needsUpdate = true;
      }
    },
    close() {
      group.removeFromParent();
      for (const object of [points, lines]) {
        object?.geometry.dispose();
        object?.material.dispose();
      }
    },
  };
}
