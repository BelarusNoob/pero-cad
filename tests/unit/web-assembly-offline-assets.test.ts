import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readOfflineAssemblySvg } from '../../apps/web/src/assembly-offline-assets';
import {
  offlineAssemblyPath, offlineAssemblySvgByteLimit, offlineBundleFormat, offlineDrawingPath,
  type OfflineMime, type OfflinePackageRecord,
} from '../../packages/web-model/src/assembly-offline-contract';

const readOfflineFile = vi.hoisted(() => vi.fn());
vi.mock('../../apps/web/src/offline-assembly', () => ({ readOfflineFile }));

const path = offlineAssemblyPath(0, 0);
const part = offlineDrawingPath(0, 'face-a');
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><title>Сборка кухни</title></svg>';

function packageWith(mime: OfflineMime, bytes: number, file = path): OfflinePackageRecord {
  return {
    id: 'пакет', accountKey: 'ключ', downloadedAt: 123,
    manifest: {
      format: offlineBundleFormat,
      assignment: {
        id: '00000000-0000-4000-8000-000000000001', projectId: '00000000-0000-4000-8000-000000000002',
        projectName: 'Кухня', revision: { id: '00000000-0000-4000-8000-000000000003', number: 2 },
        assignedAt: '2026-12-03T00:00:00.000Z',
      },
      files: [{ path: file, mime, bytes, chunkSha256: [] }],
    },
  };
}

function readBlob(blob: Blob, file = path, signal = new AbortController().signal) {
  readOfflineFile.mockResolvedValueOnce(blob);
  return readOfflineAssemblySvg(packageWith(blob.type as OfflineMime, blob.size, file), file, signal);
}

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe('Сохранённые SVG сборки', () => {
  it('распаковывает gzip при открытии и возвращает Blob с типом SVG', async () => {
    const encoded = new Blob([new Uint8Array(gzipSync(svg))], { type: 'application/gzip' });
    const result = await readBlob(encoded);
    expect(result.type).toBe('image/svg+xml');
    await expect(result.text()).resolves.toBe(svg);
    expect(encoded.type).toBe('application/gzip');
    expect(readOfflineFile).toHaveBeenCalledOnce();
  });

  it('оставляет прежние несжатые виды и чертежи доступными без декодера', async () => {
    vi.stubGlobal('DecompressionStream', undefined);
    const blob = new Blob([svg], { type: 'image/svg+xml' });
    await expect(readBlob(blob)).resolves.toBe(blob);
    await expect(readBlob(blob, part)).resolves.toBe(blob);
  });

  it('отклоняет превышение предела распаковки, неправильный CRC и gzip чертежа детали', async () => {
    const excessive = new Uint8Array(gzipSync(Buffer.alloc(offlineAssemblySvgByteLimit + 1, 120)));
    await expect(readBlob(new Blob([excessive], { type: 'application/gzip' })))
      .rejects.toMatchObject({ status: 422, message: expect.stringMatching(/6 МиБ/u) });
    const invalid = new Uint8Array(gzipSync(Buffer.alloc(offlineAssemblySvgByteLimit, 120)));
    invalid[invalid.length - 8] ^= 0x80;
    await expect(readBlob(new Blob([invalid], { type: 'application/gzip' })))
      .rejects.toMatchObject({ status: 422, message: 'Чертёж офлайн-комплекта повреждён.' });
    const wrongPath = new Blob([new Uint8Array(gzipSync(svg))], { type: 'application/gzip' });
    await expect(readBlob(wrongPath, part)).rejects.toHaveProperty('status', 422);
  });

  it('распаковывает данные ровно на пределе и сохраняет причину уже отменённого чтения', async () => {
    const encoded = new Blob([new Uint8Array(gzipSync(Buffer.alloc(offlineAssemblySvgByteLimit, 120)))],
      { type: 'application/gzip' });
    expect((await readBlob(encoded)).size).toBe(offlineAssemblySvgByteLimit);
    const controller = new AbortController();
    const reason = new DOMException('Смена маршрута', 'AbortError');
    controller.abort(reason);
    await expect(readBlob(encoded, path, controller.signal)).rejects.toBe(reason);
    expect(readOfflineFile).toHaveBeenCalledOnce();
  });

  it('передаёт причину отмены во время чтения сжатой порции', async () => {
    const encoded = new Blob([new Uint8Array(gzipSync(svg))], { type: 'application/gzip' });
    const portion = encoded.slice(0);
    const bytes = await portion.arrayBuffer();
    let release!: () => void;
    const pending = new Promise<ArrayBuffer>(resolve => { release = () => resolve(bytes); });
    const read = vi.spyOn(portion, 'arrayBuffer').mockReturnValueOnce(pending);
    const slice = vi.spyOn(encoded, 'slice').mockReturnValueOnce(portion);
    const controller = new AbortController();
    const reason = new DOMException('Смена маршрута', 'AbortError');
    const rejection = expect(readBlob(encoded, path, controller.signal)).rejects.toBe(reason);
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      controller.abort(reason);
    } finally { release(); }
    await rejection;
    expect(slice).toHaveBeenCalledOnce();
  });
});
