import { ApiError } from './api';
import type { PhotoModel } from './approval3d-api';
import { referenceHash } from './approval3d-engineering-files';

const limit = 32 * 1024 ** 2;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

async function sketchFailure(response: Response) {
  const { status } = response;
  if ([401, 403, 404, 410].includes(status)) return new ApiError(status, 'Нет доступа к этой редакции.');
  if ([409, 413, 422, 429, 503].includes(status) &&
      response.headers.get('Content-Type')?.split(';')[0] === 'application/json') {
    const data = await response.json().catch(() => null);
    if (typeof data?.error === 'string' && data.error.trim() && data.error.length <= 500)
      return new ApiError(status, data.error);
  }
  return new ApiError(status, 'Сервис временно недоступен.');
}

export async function boundedBody(response: Response, maxBytes: number, invalid: ApiError, oversized: ApiError) {
  // При сжатии Content-Length относится к передаче, а fetch уже распаковал тело.
  const encoding = response.headers.get('Content-Encoding')?.toLowerCase();
  const length = encoding && encoding !== 'identity' ? null : response.headers.get('Content-Length');
  if (!response.body) throw invalid;
  if (Number(length) > maxBytes) {
    void response.body.cancel().catch(() => {});
    throw oversized;
  }

  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw oversized;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (length !== null && String(size) !== length) throw invalid;
  return chunks;
}

async function checkedFile(response: Response, name: string) {
  const invalid = new ApiError(422, 'Не удалось проверить размер, формат BZ85 или SHA-256 эскиза. Повторите скачивание.');
  const oversized = new ApiError(413, 'Размер эскиза превышает 32 МиБ.');
  const hash = response.headers.get('X-Pero-Sketch-Sha256');
  if (!hash || !/^[a-f0-9]{64}$/u.test(hash)) throw invalid;
  const chunks = await boundedBody(response, limit, invalid, oversized);
  const file = new File(chunks, name, { type: 'application/octet-stream' });
  if (await referenceHash(file).catch(() => null) !== hash) throw invalid;
  return file;
}

function sketchWarnings(scene: PhotoModel['revision']['scene'], header: string | null) {
  let radii = 0, extruded = 0, turned = 0;
  for (const part of scene.parts) {
    if (part.shape === 'sphere') turned++;
    if (part.shape && part.shape !== 'box') continue;
    if (part.radius === undefined) radii++;
    // При двух равных кратчайших сторонах одну можно выбрать нормалью панели.
    if (part.role === 'handle' || !part.grain) continue;
    const grain = 'xyz'.indexOf(part.grain);
    if (part.size.every((size, axis) => axis === grain || size > part.size[grain])) extruded++;
  }
  const counts = `,radii=${radii},extruded=${extruded},turned=${turned}`;
  if (header !== 'incomplete=0' + counts && header !== 'incomplete=1' + counts) return;
  return { incomplete: header.startsWith('incomplete=1'), radii, extruded, turned };
}

export async function readSketch(project: PhotoModel, signal: AbortSignal) {
  const { id, number, scene } = project.revision;
  if (!uuid.test(project.id) || !uuid.test(id) || !Number.isSafeInteger(number) || number < 1)
    throw new ApiError(400, 'Выберите сохранённую редакцию.');
  if (!crypto.subtle) throw new ApiError(400, 'Для проверки SHA-256 откройте сайт через HTTPS.');
  const path = `/api/web/approval3d/projects/${project.id}/revisions/${id}/sketch.b3d`;
  const response = await fetch(path, { signal, redirect: 'error', cache: 'no-store' });
  if (!response.ok) throw await sketchFailure(response);
  const { headers } = response;
  const name = `ЭСКИЗ-редакция-${number}.b3d`;
  const disposition = `attachment; filename="SKETCH-rev-${number}.b3d"; filename*=UTF-8''${encodeURIComponent(name)}`;
  const warnings = sketchWarnings(scene, headers.get('X-Pero-Sketch-Warnings'));
  const sections = project.revision.requirements?.sectionAxes?.length ?? 0;
  if (response.status !== 200 || headers.get('Content-Type') !== 'application/octet-stream' ||
      !headers.get('Cache-Control')?.split(',').some(value => value.trim().toLowerCase() === 'no-store') ||
      headers.get('Content-Disposition') !== disposition || headers.get('X-Pero-Sketch-Kind') !== 'approval-sketch' ||
      headers.get('X-Pero-Sketch-Revision') !== id || headers.get('X-Pero-Sketch-Parts') !== String(scene.parts.length) ||
      headers.get('X-Pero-Sketch-Sections') !== (sections ? String(sections) : null) ||
      headers.get('X-Pero-Sketch-Motions') !== String(scene.motions.length) || !warnings)
    throw new ApiError(409, 'Файл не соответствует выбранной редакции.');
  const file = await checkedFile(response, name);
  signal.throwIfAborted();
  return { file, warnings };
}
