import { BufferAttribute, MathUtils, MeshStandardMaterial, Texture, Vector3 } from 'three';
import type { BufferGeometry, Mesh } from 'three';
import { archivedArTexturePixels } from './ar-glb';
import { arAwait, arResources, recordArTexture, releaseArResources, type ArResources } from './ar-resources';
import { editableReviewParts, meshTextureSpace, panelTextureSpace, type ReviewSurfaceTexture } from './review-materials';
import { loadReviewTexture } from './three-assets';
import type { Scene } from './types';

export type ArAppearanceMesh = { id: string; source: Mesh; target: Mesh; primary: boolean };
type TextureSpace = ReturnType<typeof panelTextureSpace>;
const maxDecorImages = 12;
const maxDecorPixels = 16 * 1024 * 1024;
const maxUvVertices = 450_000;

function validProjection(source: ReviewSurfaceTexture): boolean {
  return Number.isFinite(source.rotationDeg) && [source.scaleMm, source.scaleMmY].every(value =>
    Number.isFinite(value) && value >= .001 && value <= 1_000_000) &&
    (source.color === undefined || /^#[0-9a-f]{6}$/iu.test(source.color));
}

function bakeUv(geometry: BufferGeometry, space: TextureSpace, source: ReviewSurfaceTexture): BufferGeometry | undefined {
  const position = geometry.getAttribute('position'), normal = geometry.getAttribute('normal');
  if (!normal || normal.count !== position.count) return undefined;
  const angle = MathUtils.degToRad(source.rotationDeg % 360), cos = Math.cos(angle), sin = Math.sin(angle);
  const width = source.scaleMm / 1000, height = source.scaleMmY / 1000;
  const point = new Vector3(), direction = new Vector3();
  const uv = new Float32Array(position.count * 2);
  for (let index = 0; index < position.count; index++) {
    point.fromBufferAttribute(position, index).applyMatrix4(space.position);
    direction.fromBufferAttribute(normal, index).applyMatrix3(space.normal).normalize();
    const nx = Math.abs(direction.x), ny = Math.abs(direction.y), nz = Math.abs(direction.z);
    if (nx + ny + nz === 0) return undefined;
    let u = point.x, v = point.y;
    if (nz < Math.max(nx, ny)) {
      if (ny >= nx) v = point.z;
      else u = point.z;
    }
    if (space.bend.x > 0) {
      const bearing = MathUtils.euclideanModulo(Math.atan2(point.z, point.x) - space.bend.y, Math.PI * 2);
      if (ny < .85) { u = (bearing <= space.bend.z + .0001 ? bearing : 0) * space.bend.x; v = point.y; }
      else { u = point.x; v = point.z; }
    }
    uv[index * 2] = (cos * u + sin * v) / width;
    uv[index * 2 + 1] = (cos * v - sin * u) / height;
    if (!Number.isFinite(uv[index * 2]) || !Number.isFinite(uv[index * 2 + 1])) return undefined;
  }
  return geometry.clone().setAttribute('uv', new BufferAttribute(uv, 2));
}

function hasOtherMaps(material: MeshStandardMaterial): boolean {
  return Object.entries(material).some(([key, value]) => key !== 'map' && key !== 'envMap' && value instanceof Texture);
}

function releaseLateTexture(texture?: Texture) {
  if (!texture) return;
  const resources = arResources();
  recordArTexture(resources, texture);
  releaseArResources(resources);
}

export async function applyArAppearance(
  scene: Scene, records: readonly ArAppearanceMesh[], appearances: ReadonlyMap<string, ReviewSurfaceTexture>,
  signal: AbortSignal, owned: ArResources,
): Promise<boolean> {
  const editable = editableReviewParts(scene);
  const panels = new Map(scene.panels.map(panel => [panel.id, panel]));
  const decoded = new Map<string, Texture | undefined>();
  const applied = new Set<string>();
  let pixels = 0, vertices = 0;
  for (const record of records) {
    signal.throwIfAborted();
    const source = appearances.get(record.id);
    if (!record.primary || !source || !editable.has(record.id) || !validProjection(source)) continue;
    const material = record.source.material;
    const position = record.source.geometry.getAttribute('position');
    if (!(material instanceof MeshStandardMaterial) || hasOtherMaps(material) || !position || vertices + position.count > maxUvVertices)
      continue;
    if (!decoded.has(source.url)) {
      if (decoded.size >= maxDecorImages) continue;
      decoded.set(source.url, undefined);
      try {
        const cost = await archivedArTexturePixels(source.url, signal);
        if (!cost || pixels + cost > maxDecorPixels) continue;
        const texture = await arAwait(loadReviewTexture(source.url), signal, releaseLateTexture);
        if (!texture) continue;
        recordArTexture(owned, texture);
        signal.throwIfAborted();
        pixels += cost;
        decoded.set(source.url, texture);
      } catch {
        signal.throwIfAborted();
        continue;
      }
    }
    const texture = decoded.get(source.url);
    if (!texture) continue;
    const panel = panels.get(record.id);
    const space = panel ? panelTextureSpace(panel, record.source) : meshTextureSpace(record.source);
    const geometry = bakeUv(record.source.geometry, space, source);
    if (!geometry) continue;
    owned.geometries.add(geometry);
    const colored = material.clone();
    owned.materials.add(colored);
    // UV теперь входят в меш и работают в WebXR и при локальной выгрузке USDZ.
    colored.map = texture;
    colored.color.set(source.color ?? 0xffffff);
    colored.needsUpdate = true;
    record.target.geometry = geometry;
    record.target.material = colored;
    vertices += position.count;
    applied.add(record.id);
  }
  return records.some(record => appearances.has(record.id) && !applied.has(record.id));
}
