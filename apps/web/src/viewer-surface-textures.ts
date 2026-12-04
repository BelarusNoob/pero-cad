import { ShaderChunk, Texture } from 'three';
import type { Material } from 'three';
import { inheritProjectiveTextureShader } from './three-projective-texture';

const mapRgbAndAlpha = 'diffuseColor *= sampledDiffuseColor;';
const mapAlphaOnly = 'diffuseColor.a *= sampledDiffuseColor.a;';
const alphaMapFragment = ShaderChunk.map_fragment.replace(mapRgbAndAlpha, mapAlphaOnly);

export function createViewerSurfaceTextures() {
  const variants = new Map<Material, { material: Material; release: () => void }>();

  function flat(base: Material) {
    if (!('map' in base) || !(base.map instanceof Texture)) return base;
    const cached = variants.get(base);
    if (cached) return cached.material;
    const material = base.clone();
    if (!('map' in material)) return base;
    if (base.transparent || base.alphaTest > 0 || base.alphaHash || base.alphaToCoverage) {
      // Прозрачная карта оставляет форму выреза, а её цвет не заменяет цвет материала.
      material.onBeforeCompile = function (shader, renderer) {
        base.onBeforeCompile.call(this, shader, renderer);
        shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>', alphaMapFragment)
          .replace(mapRgbAndAlpha, mapAlphaOnly);
      };
      material.customProgramCacheKey = () => `${base.customProgramCacheKey()}:pero-map-alpha-only`;
      inheritProjectiveTextureShader(base, material);
    } else {
      material.map = null;
      material.onBeforeCompile = base.onBeforeCompile;
      material.customProgramCacheKey = base.customProgramCacheKey;
    }
    const release = () => {
      base.removeEventListener('dispose', release);
      variants.delete(base);
      material.dispose();
    };
    variants.set(base, { material, release });
    base.addEventListener('dispose', release);
    return material;
  }

  return {
    flat,
    close() { for (const { release } of variants.values()) release(); },
  };
}
