import { Matrix4, Quaternion, Vector3 } from 'three';
import type { CompoundAssemblyInput } from './compound-geometry.js';
import { rectangle } from './contours.js';
import { modelError, type Vec3 } from './spec.js';

type Brace = {
  id: string;
  name: string;
  from: Vec3;
  to: Vec3;
  widthMm: number;
  stockDepthMm: number;
  planeNormal: Vec3;
  color?: string;
};
type SolidNode = Extract<CompoundAssemblyInput['nodes'][number], { kind: 'solid' }>;

/** Build a rectangular metal member whose two end caps are centred at the specified points. */
export function makeCompoundBrace({ id, name, from, to, widthMm, stockDepthMm, planeNormal, color }: Brace): SolidNode {
  if (![...from, ...to, ...planeNormal, widthMm, stockDepthMm].every(Number.isFinite))
    throw modelError('MODEL_INVALID', name + ' — проверьте размеры и координаты раскоса.');
  const start = new Vector3(...from), direction = new Vector3(...to).sub(start);
  const length = direction.length();
  if (length < .01 || length > 12000 || widthMm < .01 || widthMm > 12000 || stockDepthMm < .01 || stockDepthMm > 12000 ||
      widthMm * stockDepthMm < .01)
    throw modelError('MODEL_INVALID', name + ' — раскос должен иметь ненулевые длину и сечение.');

  direction.multiplyScalar(1 / length);
  const depthAxis = new Vector3(...planeNormal);
  if (depthAxis.length() < 1e-8 || !Number.isFinite(depthAxis.length()))
    throw modelError('MODEL_INVALID', name + ' — задайте нормаль к плоскости раскоса.');
  depthAxis.normalize();
  const drift = depthAxis.dot(direction);
  if (Math.abs(drift) > 1e-4)
    throw modelError('MODEL_INVALID', name + ' — оба конца раскоса должны лежать в одной плоскости.');
  depthAxis.addScaledVector(direction, -drift).normalize();
  const widthAxis = depthAxis.clone().cross(direction);
  const basis = new Matrix4().makeBasis(widthAxis, depthAxis, direction);
  const rotation = new Quaternion().setFromRotationMatrix(basis).normalize().toArray();
  const [x, y, z] = start.addScaledVector(widthAxis, -widthMm / 2).addScaledVector(depthAxis, -stockDepthMm / 2).toArray();
  return { id, name, kind: 'solid', ...(color ? { appearance: { color } } : {}), solid: {
    x, y, z, rotation, role: 'brace', materialId: 'metal-aluminum-graphite',
    geometry: { kind: 'extrusion', height: length, contours: [rectangle(widthMm, stockDepthMm)] },
  } };
}
