import { MathUtils, Matrix3, Matrix4, MeshStandardMaterial, Quaternion, Vector2, Vector3 } from 'three';
import type { Mesh, Material, Texture } from 'three';
import { isReviewDecorMaterial } from '../../../packages/web-model/src/review-decor-material';
import { panelAxes } from './geometry';
import type { Panel, Scene } from './types';

export interface ReviewSurfaceTexture {
  url: string;
  scaleMm: number;
  scaleMmY: number;
  rotationDeg: number;
  color?: string;
}

interface PanelTextureSpace {
  position: Matrix4;
  normal: Matrix3;
  bend: Vector3;
}

export interface ReviewMesh {
  id: string;
  mesh: Mesh;
  original: Material | Material[];
  primary: boolean;
  textureSpace?: PanelTextureSpace;
}

export function editableReviewParts(scene: Scene): ReadonlySet<string> {
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  const candidates = [...scene.panels, ...(scene.previewParts ?? []).filter(part => part.appearanceEditable)];
  return new Set(candidates.filter(part => isReviewDecorMaterial(materials.get(part.materialId))).map(part => part.id));
}

const metres = .001;
const defaultSpace: PanelTextureSpace = { position: new Matrix4(), normal: new Matrix3(), bend: new Vector3() };

// Матрица меша относится к сохранённой CAD-сцене, до анимации и поворота камеры.
// В полной модели вершины обычно в метрах, в быстром просмотре они в миллиметрах.
export function panelTextureSpace(panel: Panel, mesh: Mesh): PanelTextureSpace {
  const panelFrame = new Matrix4();
  const bend = new Vector3();
  if (panel.bend) {
    const { center, outerRadius, startDegrees, arcDegrees } = panel.bend;
    panelFrame.makeTranslation(center[0] * metres, panel.min[1] * metres, center[1] * metres);
    bend.set(outerRadius * metres, MathUtils.degToRad(startDegrees), MathUtils.degToRad(arcDegrees));
  } else if (panel.frame) {
    panelFrame.compose(new Vector3(...panel.frame.origin).multiplyScalar(metres),
      new Quaternion(...panel.frame.rotation), new Vector3(1, 1, 1));
  } else {
    const [u, v, normal] = panelAxes(panel.plane).map(axis => new Vector3().setComponent(axis, 1));
    panelFrame.makeBasis(u, v, normal).setPosition(new Vector3(...panel.min).multiplyScalar(metres));
  }
  const position = panelFrame.invert().multiply(mesh.matrixWorld);
  return { position, normal: new Matrix3().getNormalMatrix(position), bend };
}

// Для готовой сетки сохраняем направления локальных осей с их длиной в метрах.
export function meshTextureSpace(mesh: Mesh): PanelTextureSpace {
  const scale = new Vector3().setFromMatrixScale(mesh.matrixWorld);
  const position = new Matrix4().makeScale(scale.x, scale.y, scale.z);
  return { position, normal: new Matrix3().getNormalMatrix(position), bend: new Vector3() };
}

const panelTextureUniforms = `
  uniform mat4 reviewPanelSpace;
  uniform mat3 reviewPanelNormal;
  uniform vec3 reviewPanelBend;
  uniform vec2 reviewDecorRepeat;
  uniform vec2 reviewDecorRotation;
`;

// Раппорт исходного материала уже запечён в UV GLB, поэтому берём координаты панели.
const panelTextureProjection = `
  #ifdef USE_MAP
    vec3 panelPosition = (reviewPanelSpace * vec4(position, 1.0)).xyz;
    vec3 panelNormal = abs(normalize(reviewPanelNormal * normal));
    vec2 panelUV = panelNormal.z >= max(panelNormal.x, panelNormal.y)
      ? panelPosition.xy : (panelNormal.y >= panelNormal.x ? panelPosition.xz : panelPosition.zy);
    if (reviewPanelBend.x > 0.0) {
      float angle = mod(atan(panelPosition.z, panelPosition.x) - reviewPanelBend.y, 6.28318530718);
      if (angle > reviewPanelBend.z + 0.0001) angle = 0.0;
      panelUV = panelNormal.y < 0.85 ? vec2(angle * reviewPanelBend.x, panelPosition.y) : panelPosition.xz;
    }
    float grainCos = reviewDecorRotation.x, grainSin = reviewDecorRotation.y;
    vec2 rotatedUV = vec2(grainCos * panelUV.x + grainSin * panelUV.y, grainCos * panelUV.y - grainSin * panelUV.x);
    vMapUv = rotatedUV / reviewDecorRepeat;
  #endif
`;

function reviewMaterial(base: MeshStandardMaterial, texture: Texture,
  source: ReviewSurfaceTexture, space = defaultSpace) {
  const material = base.clone();
  material.color.set(source.color ?? 0xffffff);
  material.map = texture;
  const angle = MathUtils.degToRad(source.rotationDeg % 360);
  const repeat = new Vector2(source.scaleMm / 1000, source.scaleMmY / 1000);
  const rotation = new Vector2(Math.cos(angle), Math.sin(angle));
  material.onBeforeCompile = shader => {
    shader.uniforms.reviewPanelSpace = { value: space.position };
    shader.uniforms.reviewPanelNormal = { value: space.normal };
    shader.uniforms.reviewPanelBend = { value: space.bend };
    shader.uniforms.reviewDecorRepeat = { value: repeat };
    shader.uniforms.reviewDecorRotation = { value: rotation };
    shader.vertexShader = panelTextureUniforms +
      shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>' + panelTextureProjection);
  };
  material.customProgramCacheKey = () => 'pero-review-panel-uv';
  material.needsUpdate = true;
  return material;
}

function validProjection(source: ReviewSurfaceTexture): boolean {
  return Number.isFinite(source.rotationDeg) && [source.scaleMm, source.scaleMmY].every(value => {
    const repeat = Math.fround(value * metres);
    return Number.isFinite(repeat) && repeat > 0;
  });
}

export function createReviewMaterials(panels: ReadonlySet<string>,
  loadTexture: (url: string) => Promise<Texture | undefined>, onChange: () => void) {
  const textures = new Map<string, { image?: Texture }>();
  const materials = new Map<Mesh, { image: Texture; source: ReviewSurfaceTexture; material: MeshStandardMaterial }>();
  let parts: readonly ReviewMesh[] = [];
  let assignments = new Map<string, ReviewSurfaceTexture>();

  function apply() {
    let updated = false;
    for (const { id, mesh, original, textureSpace } of parts) {
      const current = materials.get(mesh);
      const source = assignments.get(id);
      const image = source ? textures.get(source.url)?.image : undefined;
      if (!current && !image) continue;
      if (current && image === current.image && source && current.source.scaleMm === source.scaleMm &&
          current.source.scaleMmY === source.scaleMmY && current.source.rotationDeg === source.rotationDeg &&
          current.source.color === source.color) continue;
      if (current) {
        current.material.dispose();
        materials.delete(mesh);
      }
      if (image && source && original instanceof MeshStandardMaterial) {
        materials.set(mesh, { image, source, material: reviewMaterial(original, image, source, textureSpace) });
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
    setTextures(next?: ReadonlyMap<string, ReviewSurfaceTexture>) {
      assignments = new Map([...(next ?? [])].filter(([id, source]) => panels.has(id) && validProjection(source)));
      const wanted = new Set([...assignments.values()].map(source => source.url));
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
