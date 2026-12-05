import { framePoint, multiplyRotation } from './frames.js';
import type { NativeNode } from './native-artifact.js';
import type { Scene } from './spec.js';

const rotationTolerance = 1e-6;

function uniqueChild(node: NativeNode, name: string) {
  const matches = node.children.filter(child => child.name === name);
  return matches.length === 1 ? matches[0] : undefined;
}

function cameraNumber(node: NativeNode, name: string) {
  const field = uniqueChild(node, name);
  if (field && !field.children.length && typeof field.value === 'number' && Number.isFinite(field.value)) return field.value;
}

export function readB3dCamera(camera: NativeNode | undefined): Scene['referenceView'] {
  if (!camera || camera.value !== undefined) return;
  const angleX = cameraNumber(camera, 'AngleX'), angleY = cameraNumber(camera, 'AngleY');
  const orientation = uniqueChild(camera, 'NavRot');
  if (angleX === undefined || angleY === undefined || !orientation || orientation.value !== undefined || orientation.children.length !== 4) return;
  const projections = camera.children.filter(child => child.name === 'Perspective');
  if (projections.length > 1 || projections.some(field => field.children.length || typeof field.value !== 'boolean')) return;

  const rotation = ['x', 'y', 'z', 'q'].map(name => cameraNumber(orientation, name));
  if (!rotation.every(value => value !== undefined)) return;
  const length = Math.hypot(...rotation);
  if (Math.abs(length - 1) > rotationTolerance) return;
  const normalized = rotation.map(value => value / length);

  // NavRot хранит поворот в систему камеры, подтверждённый углами вокруг X и Y в градусах.
  const x = (angleX % 360) * Math.PI / 360, y = (angleY % 360) * Math.PI / 360;
  const expected = multiplyRotation([Math.sin(x), 0, 0, Math.cos(x)], [0, Math.sin(y), 0, Math.cos(y)]);
  const dot = normalized.reduce((sum, value, index) => sum + value * expected[index], 0);
  const sign = dot < 0 ? -1 : 1;
  if (normalized.some((value, index) => Math.abs(value - sign * expected[index]) > rotationTolerance)) return;
  const [qx, qy, qz, qw] = normalized;
  const direction = framePoint({ origin: [0, 0, 0], rotation: [-qx, -qy, -qz, qw] }, [0, 0, 1]);
  return { direction, flipDepth: true, perspectiveOnly: true };
}
