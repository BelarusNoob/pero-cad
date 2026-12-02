import { decorTextureParams, defaultDecorCatalog } from '@bazis/web-model';
import { isReviewDecorMaterial } from '../../../../packages/web-model/src/review-decor-material.js';
import type { CadOwnerAppearanceChange, CadPreparedOwnerAppearance } from './cad-store.js';
import { digest } from './storage.js';
import { WebError, type Scene } from './types.js';
import { stringValue } from './web-input.js';

export function ownerAppearanceChanges(input: unknown): CadOwnerAppearanceChange[] {
  if (!Array.isArray(input) || !input.length || input.length > 128) {
    throw new WebError(400, 'Выберите детали для изменения декора.');
  }
  const seen = new Set<string>();
  return input.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      !('partId' in entry) || !('decorId' in entry)) {
      throw new WebError(400, 'Укажите деталь и декор.');
    }
    const partId = stringValue(entry.partId, 'деталь', 200);
    if (seen.has(partId)) throw new WebError(400, 'Детали в списке должны различаться.');
    seen.add(partId);
    const decorId = entry.decorId === null ? null : stringValue(entry.decorId, 'декор', 64);
    return { partId, decorId };
  });
}

export function prepareImportedOwnerAppearance(
  scene: Scene, changes: readonly CadOwnerAppearanceChange[],
): CadPreparedOwnerAppearance[] {
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  const parts = new Map([
    ...scene.panels, ...(scene.previewParts ?? []).filter(part => part.appearanceEditable),
  ].map(part => [part.id, part]));
  const catalog = defaultDecorCatalog();
  return changes.map(({ partId, decorId }) => {
    const part = parts.get(partId);
    if (!part || !isReviewDecorMaterial(materials.get(part.materialId))) {
      throw new WebError(422, 'На этой детали нельзя заменить декор.');
    }
    if (decorId === null) return { partId, appearance: null };
    const entry = catalog.find(decorId);
    const image = entry && catalog.texture(entry.id);
    if (!entry || !image) throw new WebError(422, 'Декор или его текстура недоступны.');
    const { scaleMm, scaleMmY, rotationDeg } = decorTextureParams(entry);
    return {
      partId, appearance: { decorId, imageSha256: digest(image.bytes), scaleMm, scaleMmY, rotationDeg },
      asset: { bytes: image.bytes, mimeType: 'image/jpeg' },
    };
  });
}

export function ownerAppearanceImageHash(input: string): string {
  if (!/^[0-9a-f]{64}$/u.test(input)) throw new WebError(404, 'Текстура редакции не найдена.');
  return input;
}
