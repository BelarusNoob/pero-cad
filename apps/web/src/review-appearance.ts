import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { errorText } from './api';
import { reviewAppearance, reviewDecorImage, reviewDenied } from './review-api';
import type { ReviewAppearance, ReviewPublication } from './review-api';
import { useDecorImages } from './use-decor-images';
import type { ReviewSurfaceTexture } from './review-materials';

export function useReviewAppearance(publication: ReviewPublication, enabled: boolean, version: number) {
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
    const current = () => !abort.signal.aborted && !publication.signal.aborted;
    let timer: number | undefined;
    async function refresh() {
      try {
        const next = await reviewAppearance(publication, abort.signal);
        if (!current()) return;
        setReadError('');
        accept(next);
        if (next.version < version) timer = window.setTimeout(refresh, 1200);
      } catch (failure) {
        if (!current()) return;
        if (reviewDenied(failure)) publication.onAccessFailure(failure);
        else {
          setReadError(errorText(failure));
          timer = window.setTimeout(refresh, 2400);
        }
      }
    }
    void refresh();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [publication, enabled, version, value, accept]);

  useEffect(() => () => saving.current?.abort(), []);

  async function apply(partId: string, decorId: string | null) {
    if (publication.signal.aborted || !enabled || !value || saving.current) return;
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && !publication.signal.aborted;
    saving.current = abort;
    setSavingPart(partId);
    setSavedPart(undefined);
    setSaveError(undefined);
    try {
      const result = await reviewAppearance(publication, abort.signal, { partId, decorId });
      if (!current()) return;
      accept(result);
      setReadError('');
      setSavedPart(partId);
    } catch (failure) {
      if (!current()) return;
      if (reviewDenied(failure)) publication.onAccessFailure(failure);
      else setSaveError({ partId, message: errorText(failure) });
    } finally {
      if (current()) setSavingPart(undefined);
      saving.current = null;
    }
  }

  const overrides = useMemo(() => new Map(value?.overrides.map(item => [item.partId, item.decorId])), [value]);
  const readTexture = useCallback(async (decorId: string, signal: AbortSignal) => {
    const texture = await reviewDecorImage(publication, decorId, 'texture', signal);
    publication.signal.throwIfAborted();
    return texture;
  }, [publication]);
  const { images, failed, retry } = useDecorImages(readTexture, [...overrides.values()]);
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
