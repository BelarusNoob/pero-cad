import { isReviewDecorMaterial } from '../../../packages/web-model/src/review-decor-material';
import { ApiError, request } from './api';
import type { Scene, SceneMaterial } from './types';

const mib = 1024 * 1024;
const maxImageSize = 8 * mib;
const maxTotalSize = 64 * mib;
export const maxTextureMappings = 128;
const hash = /^[a-f0-9]{64}$/iu;
const nameKey = (name: string) => name.normalize('NFC').trim().toLocaleLowerCase('ru');

export type TextureFolderImage = { id: string; file: File; path: string; mimeType: 'image/png' | 'image/jpeg' };
export type TextureFolder = {
  images: TextureFolderImage[];
  hints: { materialName: string; fileId?: string }[];
  warnings: string[];
  modelSha256?: string;
};
export type TextureMapping = { materialId: string; fileId: string; scaleMm: number; scaleMmY?: number; rotationDeg?: number };
type Manifest = { modelSha256: string; materials: { materialName: string; file: string; sha256: string }[] };

function localPath(file: File) {
  // webkitRelativePath начинается с названия выбранной папки.
  return file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(1).join('/') : file.name;
}

function mime(file: File): TextureFolderImage['mimeType'] | undefined {
  if (/\.png$/iu.test(file.name) && (!file.type || file.type === 'image/png')) return 'image/png';
  if (/\.jpe?g$/iu.test(file.name) && (!file.type || file.type === 'image/jpeg')) return 'image/jpeg';
  return undefined;
}

function manifestData(value: unknown): Manifest | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as { format?: unknown; version?: unknown; modelFile?: unknown; modelSha256?: unknown; materials?: unknown };
  if (data.format !== 'pero-bazis-open-model' || data.version !== 1 || data.modelFile !== 'model.b3d' ||
    typeof data.modelSha256 !== 'string' || !hash.test(data.modelSha256) || !Array.isArray(data.materials)) return undefined;
  const materials: Manifest['materials'] = [];
  for (const raw of data.materials as unknown[]) {
    if (!raw || typeof raw !== 'object') return undefined;
    const entry = raw as { materialName?: unknown; file?: unknown; sha256?: unknown };
    if (typeof entry.materialName !== 'string' || !entry.materialName.trim() ||
      typeof entry.file !== 'string' || !/^textures\/[a-f0-9]{64}\.(?:png|jpg)$/iu.test(entry.file) ||
      typeof entry.sha256 !== 'string' || !hash.test(entry.sha256) ||
      entry.file.slice('textures/'.length).split('.')[0].toLowerCase() !== entry.sha256.toLowerCase()) return undefined;
    materials.push({ materialName: entry.materialName, file: entry.file, sha256: entry.sha256.toLowerCase() });
  }
  return { modelSha256: data.modelSha256.toLowerCase(), materials };
}

async function verifyImage(image: TextureFolderImage, expected: string, signal: AbortSignal) {
  if (!globalThis.crypto?.subtle) return false;
  const bytes = await image.file.arrayBuffer();
  signal.throwIfAborted();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  signal.throwIfAborted();
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') === expected;
}

export async function readTextureFolder(files: readonly File[], signal: AbortSignal): Promise<TextureFolder> {
  signal.throwIfAborted();
  const images: TextureFolderImage[] = [];
  const hints: TextureFolder['hints'] = [];
  const warnings: string[] = [];
  let excluded = 0;
  for (const file of files) {
    if (!/\.(?:png|jpe?g)$/iu.test(file.name)) continue;
    const mimeType = mime(file);
    if (mimeType && file.size > 0 && file.size <= maxImageSize) images.push({
      file, id: `texture-${images.length + 1}`, path: localPath(file), mimeType,
    });
    else excluded++;
  }
  if (excluded) warnings.push('Часть файлов пропущена. Выберите изображения JPEG или PNG до 8 МиБ каждое.');
  const manifests = files.filter(file => nameKey(localPath(file)) === 'manifest.json');
  if (!manifests.length) return { images, hints, warnings };
  let manifest: Manifest | undefined;
  if (manifests.length === 1 && manifests[0].size <= mib) {
    try { manifest = manifestData(JSON.parse(await manifests[0].text())); } catch { /* Манифест не читается. */ }
    signal.throwIfAborted();
  }
  if (!manifest) {
    warnings.push('Манифест не удалось прочитать. Проверьте соответствие материалов вручную.');
    return { images, hints, warnings };
  }
  let unverified = false;
  const checks = new Map<string, boolean>();
  for (const entry of manifest.materials) {
    const basename = entry.file.split('/').at(-1);
    const candidates = images.filter(image => image.file.webkitRelativePath ? image.path === entry.file : image.file.name === basename);
    const image = candidates.length === 1 ? candidates[0] : undefined;
    let fileId: string | undefined;
    if (image) {
      const key = `${image.id}/${entry.sha256}`;
      if (!checks.has(key)) {
        try { checks.set(key, await verifyImage(image, entry.sha256, signal)); }
        catch { signal.throwIfAborted(); checks.set(key, false); }
      }
      if (checks.get(key)) fileId = image.id;
    }
    if (!fileId) unverified = true;
    hints.push({ materialName: entry.materialName, fileId });
  }
  if (unverified) warnings.push('Часть текстур из манифеста отсутствует или не прошла проверку SHA-256.');
  return { images, hints, warnings, modelSha256: manifest.modelSha256 };
}

export async function readBazisFolder(files: readonly File[], signal: AbortSignal) {
  signal.throwIfAborted();
  const names = new Set(files.map(file => nameKey(localPath(file))));
  if (names.has('pero-open-model.json') && !names.has('manifest.json')) {
    throw new ApiError(400, 'Это исходный экспорт БАЗИС. Запустите упаковщик в Node.js 22 или новее и выберите готовую папку с manifest.json.');
  }
  const models = files.filter(file => nameKey(localPath(file)) === 'model.b3d');
  if (models.length !== 1 || !models[0].size) {
    throw new ApiError(400, 'Выберите папку экспорта с одним непустым файлом model.b3d.');
  }
  return { model: models[0], textures: await readTextureFolder(files, signal) };
}

export function eligibleTextureMaterials(scene: Pick<Scene, 'materials' | 'panels' | 'previewParts'>) {
  const used = new Set(scene.panels.map(part => part.materialId));
  for (const part of scene.previewParts ?? []) if (part.appearanceEditable) used.add(part.materialId);
  return scene.materials.filter(material => used.has(material.id) && isReviewDecorMaterial(material));
}

export function suggestTextures(materials: readonly SceneMaterial[], folder: TextureFolder) {
  const suggestions = new Map<string, string>();
  const nameCounts = new Map<string, number>();
  for (const material of materials) {
    const name = nameKey(material.name);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  for (const material of materials) {
    const name = nameKey(material.name);
    if (!name || nameCounts.get(name) !== 1) continue;
    const hints = folder.hints.filter(hint => nameKey(hint.materialName) === name);
    if (hints.length) {
      if (hints.length === 1 && hints[0].fileId) suggestions.set(material.id, hints[0].fileId);
      continue;
    }
    const images = folder.images.filter(image => nameKey(image.file.name.replace(/\.[^.]+$/u, '')) === name);
    if (images.length === 1) suggestions.set(material.id, images[0].id);
  }
  return suggestions;
}

export async function updateTextureFolder<T>(projectId: string, baseRevisionId: string, folder: TextureFolder,
  mappings: readonly TextureMapping[], key: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!mappings.length || mappings.length > maxTextureMappings) throw new ApiError(400, 'Сопоставьте от 1 до 128 материалов.');
  const ids = new Set(mappings.map(mapping => mapping.fileId));
  const images = folder.images.filter(image => ids.has(image.id));
  if (images.length !== ids.size) throw new ApiError(400, 'Выберите файл для каждого сопоставления.');
  if (images.reduce((sum, image) => sum + image.file.size, 0) > maxTotalSize) {
    throw new ApiError(413, 'Общий размер выбранных текстур не должен превышать 64 МиБ.');
  }
  const body = new FormData();
  body.append('baseRevisionId', baseRevisionId);
  if (folder.modelSha256) body.append('modelSha256', folder.modelSha256);
  body.append('mappings', JSON.stringify(mappings));
  for (const image of images) {
    const ext = image.mimeType === 'image/png' ? 'png' : 'jpg';
    const blob = image.file.type === image.mimeType ? image.file : image.file.slice(0, image.file.size, image.mimeType);
    body.append('texture:' + image.id, blob, `${image.id}.${ext}`);
  }
  return (await request<{ project: T }>(`/cad/projects/${encodeURIComponent(projectId)}/texture-folder`, {
    method: 'POST', headers: { 'Idempotency-Key': key }, body, signal, redirect: 'error',
  })).project;
}
