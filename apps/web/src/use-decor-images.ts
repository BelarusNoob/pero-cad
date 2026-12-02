import { useEffect, useMemo, useRef, useState } from 'react';
import type { ArchivedAppearance, DecorImageBytes } from './decor-assets';
import type { ReviewSurfaceTexture } from './review-materials';

type ImageUrl = { url: string; texture?: ReviewSurfaceTexture };
type ImageReader = (id: string, signal: AbortSignal) => Promise<DecorImageBytes>;
const emptyImages: ReadonlyMap<string, ImageUrl> = new Map();

export function useDecorImages(reader: ImageReader, ids: readonly string[]) {
  const cache = useRef(new Map<string, ImageUrl>());
  const [images, setImages] = useState<{ reader: ImageReader; values: ReadonlyMap<string, ImageUrl> }>();
  const [failure, setFailure] = useState<ImageReader>();
  const [epoch, setEpoch] = useState(0);
  const fingerprint = [...new Set(ids)].sort().join('\n');

  useEffect(() => () => {
    for (const { url } of cache.current.values()) URL.revokeObjectURL(url);
    cache.current.clear();
  }, [reader]);

  useEffect(() => {
    const abort = new AbortController();
    const current = cache.current;
    const ids = new Set(fingerprint ? fingerprint.split('\n') : []);
    for (const [id, { url }] of current) {
      if (ids.has(id)) continue;
      URL.revokeObjectURL(url);
      current.delete(id);
    }
    const saveImages = () => setImages({ reader, values: new Map(current) });
    saveImages();
    setFailure(undefined);
    for (const id of ids) {
      if (current.has(id)) continue;
      void reader(id, abort.signal).then(({ image, transform }) => {
        if (abort.signal.aborted) return;
        const url = URL.createObjectURL(image);
        current.set(id, { url, texture: transform && { url, ...transform } });
        saveImages();
      }).catch(() => {
        if (!abort.signal.aborted) setFailure(() => reader);
      });
    }
    return () => abort.abort();
  }, [reader, fingerprint, epoch]);

  return { images: images?.reader === reader ? images.values : emptyImages, failed: failure === reader,
    retry: () => setEpoch(value => value + 1) };
}

export function useArchivedTextures(archive: ArchivedAppearance | undefined, reader: ImageReader) {
  const records = useMemo(() => (archive?.overrides ?? []).filter(entry =>
    /^[a-f0-9]{64}$/i.test(entry.imageSha256) && Number.isFinite(entry.rotationDeg) &&
    [entry.scaleMm, entry.scaleMmY].every(value => Number.isFinite(value) && value > 0)), [archive]);
  const { images, failed, retry } = useDecorImages(reader, records.map(entry => entry.imageSha256));
  const textures = useMemo(() => {
    const result = new Map<string, ReviewSurfaceTexture>();
    for (const entry of records) {
      const item = images.get(entry.imageSha256);
      if (item) result.set(entry.partId, { url: item.url, scaleMm: entry.scaleMm, scaleMmY: entry.scaleMmY, rotationDeg: entry.rotationDeg });
    }
    return result;
  }, [images, records]);
  return { textures, failed, retry };
}
