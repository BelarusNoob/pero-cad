import { ApiError, request } from './api';
import type { ReviewSurfaceTexture } from './review-materials';
import type { DecorPage } from './types';

export type DecorChange = { partId: string; decorId: string | null };
export type ArchivedAppearance = { overrides: (Pick<ReviewSurfaceTexture, 'scaleMm' | 'scaleMmY' | 'rotationDeg'> & {
  partId: string; decorId: string; imageSha256: string;
})[] };
export type DecorImageKind = 'thumb' | 'texture';
export type DecorImageBytes = { image: Blob; transform?: Omit<ReviewSurfaceTexture, 'url'> };

export async function readDecorBlob(response: Response) {
  const image = await response.blob();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(image.type)) throw new Error('Изображение декора недоступно.');
  return image;
}

export async function readCatalogImage(response: Response, kind: DecorImageKind, useCatalogColor = false): Promise<DecorImageBytes> {
  const image = await readDecorBlob(response);
  if (kind === 'thumb') return { image };
  const number = (header: string) => {
    const value = response.headers.get(header)?.trim();
    return value ? Number(value) : NaN;
  };
  const scaleMm = number('X-Pero-Repeat-X-Mm');
  const scaleMmY = number('X-Pero-Repeat-Y-Mm');
  const rotationDeg = number('X-Pero-Rotation-Deg');
  if (!Number.isFinite(scaleMm) || scaleMm <= 0 ||
      !Number.isFinite(scaleMmY) || scaleMmY <= 0 || !Number.isFinite(rotationDeg)) {
    throw new Error('Неверные параметры рисунка декора.');
  }
  const color = useCatalogColor ? response.headers.get('X-Pero-Decor-Color')?.trim() : undefined;
  if (useCatalogColor && (!color || !/^#[a-f0-9]{6}$/i.test(color))) throw new Error('Неверный цвет декора.');
  return { image, transform: { scaleMm, scaleMmY, rotationDeg, color } };
}

async function ownerImage(path: string, signal: AbortSignal) {
  const response = await fetch('/api/web' + path, { signal, mode: 'same-origin', cache: 'no-store', redirect: 'error' });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'Изображение декора недоступно.');
  }
  return response;
}

export function ownerDecors(filters: URLSearchParams, signal: AbortSignal) {
  return request<DecorPage>(`/decors?${filters.toString()}`, { signal });
}

export async function ownerCatalogImage(decorId: string, kind: DecorImageKind, signal: AbortSignal, useCatalogColor = false) {
  const response = await ownerImage(`/decors/${encodeURIComponent(decorId)}/${kind}`, signal);
  return readCatalogImage(response, kind, useCatalogColor);
}

export async function ownerArchivedImage(path: string, signal: AbortSignal) {
  return { image: await readDecorBlob(await ownerImage(path, signal)) };
}
