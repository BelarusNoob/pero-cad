import { MeshStandardMaterial } from 'three';
import type { Mesh, Material, Texture } from 'three';
import { isReviewDecorMaterial } from '../../../packages/web-model/src/review-decor-material';
import type { Scene } from './types';

export interface ReviewMesh {
  id: string;
  mesh: Mesh;
  original: Material | Material[];
  primary: boolean;
}

export function editableReviewPanels(scene: Scene): ReadonlySet<string> {
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  return new Set(scene.panels.filter(part => isReviewDecorMaterial(materials.get(part.materialId))).map(part => part.id));
}

// Для импортированных панелей без UV проецируем текстуру по локальным осям в шейдере.
// Шаг 390 мм совпадает с базовым раппортом декоров PERO.
const panelTextureProjection = `
  #ifdef USE_MAP
    vec3 panelNormal = abs(normal);
    vec2 panelUV = panelNormal.z >= max(panelNormal.x, panelNormal.y)
      ? position.xy : (panelNormal.y >= panelNormal.x ? position.xz : position.zy);
    vMapUv = (mapTransform * vec3(panelUV / 0.39, 1.0)).xy;
  #endif
`;

function reviewMaterial(base: MeshStandardMaterial, texture: Texture, hasUv: boolean) {
  const material = base.clone();
  material.color.set(0xffffff);
  material.map = texture;
  if (!hasUv) {
    material.onBeforeCompile = shader => {
      shader.vertexShader = shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>' + panelTextureProjection);
    };
    material.customProgramCacheKey = () => 'pero-review-panel-uv';
  }
  material.needsUpdate = true;
  return material;
}

export function createReviewMaterials(panels: ReadonlySet<string>,
  loadTexture: (url: string) => Promise<Texture | undefined>, onChange: () => void) {
  const textures = new Map<string, { image?: Texture }>();
  const materials = new Map<Mesh, { image: Texture; material: MeshStandardMaterial }>();
  let parts: readonly ReviewMesh[] = [];
  let assignments = new Map<string, string>();

  function apply() {
    let updated = false;
    for (const { id, mesh, original } of parts) {
      const current = materials.get(mesh);
      const url = assignments.get(id);
      const image = url ? textures.get(url)?.image : undefined;
      if (current?.image === image) continue;
      if (current) {
        current.material.dispose();
        materials.delete(mesh);
      }
      if (image && original instanceof MeshStandardMaterial) {
        materials.set(mesh, { image, material: reviewMaterial(original, image, mesh.geometry.hasAttribute('uv')) });
      }
      updated = true;
    }
    if (updated) onChange();
  }

  function clearMaterials() {
    for (const { material } of materials.values()) material.dispose();
    materials.clear();
  }

  return {
    setParts(next: readonly ReviewMesh[]) {
      clearMaterials();
      parts = next.filter(part => part.primary && panels.has(part.id) && part.original instanceof MeshStandardMaterial);
      apply();
    },
    setTextures(next?: ReadonlyMap<string, string>) {
      assignments = new Map([...(next ?? [])].filter(([id]) => panels.has(id)));
      const wanted = new Set(assignments.values());
      for (const [url, entry] of textures) {
        if (wanted.has(url)) continue;
        textures.delete(url);
        entry.image?.dispose();
      }
      for (const url of wanted) {
        if (textures.has(url)) continue;
        const entry: { image?: Texture } = {};
        textures.set(url, entry);
        void loadTexture(url).then(image => {
          if (!image) return;
          if (textures.get(url) !== entry) {
            image.dispose();
            return;
          }
          entry.image = image;
          apply();
        }).catch(() => { /* Недоступная текстура оставляет исходный материал. */ });
      }
      apply();
    },
    materialFor(part: ReviewMesh) {
      return materials.get(part.mesh)?.material;
    },
    close() {
      clearMaterials();
      for (const { image } of textures.values()) image?.dispose();
      textures.clear();
      assignments.clear();
      parts = [];
    },
  };
}
