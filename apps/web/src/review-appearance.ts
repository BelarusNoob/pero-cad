import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { errorText } from './api';
import { reviewAppearance, reviewDecorImage, reviewDenied } from './review-api';
import type { ReviewAppearance, ReviewDecorImage } from './review-api';
import type { ReviewSurfaceTexture } from './review-materials';

type ImageUrl = { url: string; texture?: ReviewSurfaceTexture };

export function useReviewDecorImages(token: string, decorIds: readonly string[], kind: ReviewDecorImage) {
  const cache = useRef(new Map<string, ImageUrl>());
  const [images, setImages] = useState<ReadonlyMap<string, ImageUrl>>(() => new Map());
  const [failed, setFailed] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const fingerprint = [...new Set(decorIds)].sort().join('\n');

  useEffect(() => () => {
    for (const { url } of cache.current.values()) URL.revokeObjectURL(url);
    cache.current.clear();
  }, [token, kind]);

  useEffect(() => {
    const abort = new AbortController();
    const current = cache.current;
    const ids = new Set(fingerprint ? fingerprint.split('\n') : []);
    for (const [id, { url }] of current) {
      if (ids.has(id)) continue;
      URL.revokeObjectURL(url);
      current.delete(id);
    }
    setImages(new Map(current));
    setFailed(false);
    for (const id of ids) {
      if (current.has(id)) continue;
      void reviewDecorImage(token, id, kind, abort.signal).then(({ image, transform }) => {
        if (abort.signal.aborted) return;
        const url = URL.createObjectURL(image);
        current.set(id, { url, texture: transform && { url, ...transform } });
        setImages(new Map(current));
      }).catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    }
    return () => abort.abort();
  }, [token, fingerprint, kind, epoch]);

  return { images, failed, retry: () => setEpoch(value => value + 1) };
}

export function useReviewAppearance(token: string, enabled: boolean, version: number, onDenied: () => void) {
  const [value, setValue] = useState<ReviewAppearance>();
  const [readError, setReadError] = useState('');
  const [saveError, setSaveError] = useState<{ partId: string; message: string }>();
  const [savingPart, setSavingPart] = useState<string>();
  const [savedPart, setSavedPart] = useState<string>();
  const saving = useRef<AbortController | null>(null);
  const accept = useCallback((next: ReviewAppearance) => {
    setValue(previous => previous && previous.version >= next.version ? previous : next);
  }, []);

  useEffect(() => {
    if (!enabled || value && value.version >= version) return;
    const abort = new AbortController();
    let timer: number | undefined;
    async function refresh() {
      try {
        const next = await reviewAppearance(token, abort.signal);
        if (abort.signal.aborted) return;
        setReadError('');
        accept(next);
        if (next.version < version) timer = window.setTimeout(refresh, 1200);
      } catch (failure) {
        if (abort.signal.aborted) return;
        if (reviewDenied(failure)) onDenied();
        else {
          setReadError(errorText(failure));
          timer = window.setTimeout(refresh, 2400);
        }
      }
    }
    void refresh();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [token, enabled, version, value, accept, onDenied]);

  useEffect(() => () => saving.current?.abort(), []);

  async function apply(partId: string, decorId: string | null) {
    if (!enabled || !value || saving.current) return;
    const abort = new AbortController();
    saving.current = abort;
    setSavingPart(partId);
    setSavedPart(undefined);
    setSaveError(undefined);
    try {
      const result = await reviewAppearance(token, abort.signal, { partId, decorId });
      if (abort.signal.aborted) return;
      accept(result);
      setReadError('');
      setSavedPart(partId);
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (reviewDenied(failure)) onDenied();
      else setSaveError({ partId, message: errorText(failure) });
    } finally {
      if (!abort.signal.aborted) setSavingPart(undefined);
      saving.current = null;
    }
  }

  const overrides = useMemo(() => new Map(value?.overrides.map(item => [item.partId, item.decorId])), [value]);
  const { images, failed, retry } = useReviewDecorImages(token, [...overrides.values()], 'texture');
  const textures = useMemo(() => {
    const result = new Map<string, ReviewSurfaceTexture>();
    for (const [partId, decorId] of overrides) {
      const texture = images.get(decorId)?.texture;
      if (texture) result.set(partId, texture);
    }
    return result;
  }, [overrides, images]);

  return { overrides, textures, imageError: failed, retryImages: retry, readError, ready: Boolean(value), savingPart, savedPart, saveError, apply };
}
