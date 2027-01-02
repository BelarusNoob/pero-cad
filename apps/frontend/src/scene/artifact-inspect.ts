import { Vector2, Vector3, type LineSegments, type Mesh, type Raycaster } from 'three';
import type { CameraAction } from '../types.js';
import { artifactPart } from './artifact-model.js';

export type Preset = Exclude<CameraAction, 'zoom-in' | 'zoom-out'>;

// Raycaster сам учитывает слои, но не флаг visible. Через полупрозрачную
// деталь можно указать внутреннюю панель. При пустом фоне выбираем сам фасад.
export function pickPart(ray: Raycaster, meshes: (Mesh|LineSegments)[], transparentIds?: ReadonlySet<string>) {
  let nearest: string | null = null;
  for (const hit of ray.intersectObjects(meshes.filter(mesh => mesh.visible), false)) {
    const id = artifactPart(hit.object);
    if (!id) continue;
    if (!transparentIds?.has(id)) return id;
    nearest ??= id;
  }
  return nearest;
}

// При смене редакции компонент сцены иногда размонтирован до окончания
// запроса. Для текущего изделия достаточно одного снимка без ссылок на 3D.
export class OrbitMemory {
  private last?: { key: string; mode: Preset; offset: Vector3; target: Vector3; zoom: number; pan: Vector2 };

  save(key: string | undefined, size: Vector3, mode: Preset, position: Vector3, target: Vector3, zoom=1, pan=new Vector2()) {
    const radius = size.length();
    if (!key || !radius) {
      this.last = undefined;
      return;
    }
    const center = new Vector3(0, size.y / 2, 0);
    this.last = {
      key, mode, zoom, pan:pan.clone(),
      offset: position.clone().sub(target).divideScalar(radius),
      target: target.clone().sub(center).divideScalar(radius),
    };
  }

  restore(key: string | undefined, size: Vector3) {
    const state = this.last;
    if (!state || key !== state.key) {
      this.last = undefined;
      return;
    }
    const radius = size.length();
    const target = new Vector3(0, size.y / 2, 0).addScaledVector(state.target, radius);
    const position = target.clone().addScaledVector(state.offset, radius);
    return { mode: state.mode, target, position, zoom:state.zoom, pan:state.pan.clone() };
  }
}
