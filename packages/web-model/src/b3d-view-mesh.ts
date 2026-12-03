import type { Frame } from './spec.js';

export type B3dMeshPrimitive = {
  name: string;
  positions: Float32Array;
  normals: Float32Array;
  uv: Float32Array;
};

export type B3dViewMesh = {
  id: string;
  frame: Frame;
  primitives: readonly (B3dMeshPrimitive & { materialId: string })[];
  edges: Float32Array;
  lineMaterialId?: string;
};
