import { InterleavedBufferAttribute, ShaderChunk, Texture } from 'three';
import type { BufferGeometry, Material, Mesh, Object3D } from 'three';

const attribute = '_pero_q';
const projectionShaders = new WeakSet<Material['onBeforeCompile']>();
const varying = '#ifdef USE_MAP\nvarying vec3 peroMapUvQ;\n#endif\n';
const mapFragment = ShaderChunk.map_fragment.replace('vMapUv', 'peroMapUvQ.xy / peroMapUvQ.z');

function colorMap(material: Material) {
  return 'map' in material && material.map instanceof Texture ? material.map : undefined;
}

export function hasProjectiveTexture(material: Material): boolean {
  return !!colorMap(material) && projectionShaders.has(material.onBeforeCompile);
}

export function inheritProjectiveTextureShader(source: Material, target: Material) {
  if (hasProjectiveTexture(source) && colorMap(source) === colorMap(target)) projectionShaders.add(target.onBeforeCompile);
}

export function copyProjectiveTexture(source: Material, target: Material) {
  if (!hasProjectiveTexture(source) || colorMap(source) !== colorMap(target)) return;
  target.onBeforeCompile = source.onBeforeCompile;
  target.customProgramCacheKey = source.customProgramCacheKey;
  target.needsUpdate = true;
}

function enableProjection(source: Material, material: Material) {
  const compile = source.onBeforeCompile;
  const key = source.customProgramCacheKey();
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    shader.vertexShader = varying + '#ifdef USE_MAP\nattribute float _pero_q;\n#endif\n' +
      shader.vertexShader.replace('#include <uv_vertex>', `#include <uv_vertex>
        #ifdef USE_MAP
          peroMapUvQ = mapTransform * vec3( MAP_UV * _pero_q, _pero_q );
        #endif`);
    shader.fragmentShader = varying + shader.fragmentShader.replace('#include <map_fragment>', mapFragment);
  };
  projectionShaders.add(material.onBeforeCompile);
  material.customProgramCacheKey = () => `pero-projective-map:${key}`;
  material.needsUpdate = true;
}

function validateProjection(geometry: BufferGeometry) {
  const q = geometry.getAttribute(attribute);
  const uv = geometry.getAttribute('uv');
  const position = geometry.getAttribute('position');
  const array = q instanceof InterleavedBufferAttribute ? q.data.array : q.array;
  const invalid = () => new Error('В GLB повреждены проективные координаты UVQ.');
  if (q.itemSize !== 1 || !(array instanceof Float32Array) || q.normalized ||
      uv?.itemSize !== 2 || position?.itemSize !== 3 || q.count !== uv.count || q.count !== position.count) throw invalid();
  for (let i = 0; i < q.count; i++) {
    const value = q.getX(i);
    if (!Number.isFinite(value) || value === 0) throw invalid();
  }
}

export function applyGlbProjectiveTextures(roots: readonly Object3D[]) {
  const meshes = new Set<Mesh>();
  const ordinaryMaterials = new Set<Material>();
  const validated = new Set<BufferGeometry>();
  for (const root of roots) root.traverse(node => {
    const object = node as Mesh & { isLine?: boolean; isPoints?: boolean };
    if (!object.isMesh && !object.isLine && !object.isPoints) return;
    if (object.isMesh && object.geometry.hasAttribute(attribute)) {
      if (!validated.has(object.geometry)) {
        validateProjection(object.geometry);
        validated.add(object.geometry);
      }
      meshes.add(object);
    } else {
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) ordinaryMaterials.add(material);
    }
  });

  const projectedMaterials = new Map<Material, Material>();
  function project(material: Material) {
    if (!colorMap(material)) return material;
    const cached = projectedMaterials.get(material);
    if (cached) return cached;
    const projected = ordinaryMaterials.has(material) ? material.clone() : material;
    enableProjection(material, projected);
    projectedMaterials.set(material, projected);
    return projected;
  }
  for (const mesh of meshes) mesh.material = Array.isArray(mesh.material) ? mesh.material.map(project) : project(mesh.material);
}
