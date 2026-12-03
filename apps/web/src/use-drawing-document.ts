import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { ApiError, errorText } from './api';
import type { DrawingFile } from './part-drawing-api';

export type DrawingRequestScope = {
  scopeSignal?: AbortSignal;
  trackRequest?: (signal: AbortSignal) => () => boolean;
  onAccessFailure?: (failure: ApiError) => void;
};

function drawingAccessFailure(failure: unknown): failure is ApiError {
  return failure instanceof ApiError && [401, 403, 404, 409, 410, 412].includes(failure.status);
}

export function useDrawingRequests({ scopeSignal, trackRequest, onAccessFailure }: DrawingRequestScope) {
  return useMemo(() => ({
    scopeSignal,
    begin() {
      const abort = new AbortController();
      const signal = scopeSignal ? AbortSignal.any([scopeSignal, abort.signal]) : abort.signal;
      const tracked = trackRequest?.(signal);
      return { abort, signal, current: () => !signal.aborted && (tracked?.() ?? true) };
    },
    error(failure: unknown, current: () => boolean) {
      if (!current()) return undefined;
      if (drawingAccessFailure(failure)) onAccessFailure?.(failure);
      return current() ? errorText(failure) : undefined;
    },
  }), [scopeSignal, trackRequest, onAccessFailure]);
}

type DrawingRequests = ReturnType<typeof useDrawingRequests>;
type DrawingIndex<T> = { phase: 'loading' } | { phase: 'ready'; data: T } | { phase: 'error'; message: string };

export function useDrawingIndex<T>(read: (signal: AbortSignal) => Promise<T>, requests: DrawingRequests) {
  const [index, setIndex] = useState<DrawingIndex<T>>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    const { abort, signal, current } = requests.begin();
    if (!current()) return;
    void read(signal).then(data => {
      if (current()) setIndex({ phase: 'ready', data });
    }).catch((failure: unknown) => {
      const message = requests.error(failure, current);
      if (message) setIndex({ phase: 'error', message });
    });
    return () => abort.abort();
  }, [read, requests, attempt]);

  return { index, retry() {
    setIndex({ phase: 'loading' });
    setAttempt(count => count + 1);
  } };
}

type DrawingPreview<T> = { selection: T } & ({ url: string; error?: never } | { error: string; url?: never });
type DrawingDownload = (signal: AbortSignal) => Promise<DrawingFile>;

export function useDrawingViewer<T>(selection: T | undefined, read: (selection: T, signal: AbortSignal) => Promise<DrawingFile>,
  requests: DrawingRequests, closeButton: RefObject<HTMLButtonElement | null>) {
  const [preview, setPreview] = useState<DrawingPreview<T>>();
  const [attempt, setAttempt] = useState(0);
  const [activeDownload, setActiveDownload] = useState<string>();
  const [downloadError, setDownloadError] = useState('');
  const image = useRef<HTMLImageElement>(null);
  const stopPreview = useRef<() => void>(undefined);
  const downloadRequest = useRef<AbortController | null>(null);
  const releaseDownload = useRef<() => void>(undefined);

  const cancelDownload = useCallback(() => {
    downloadRequest.current?.abort();
    downloadRequest.current = null;
    releaseDownload.current?.();
  }, []);

  useLayoutEffect(() => cancelDownload, [selection, requests, cancelDownload]);
  useLayoutEffect(() => {
    if (selection === undefined) return;
    const { abort, signal, current } = requests.begin();
    if (!current()) return;
    let url: string | undefined;
    function release() {
      if (!url) return;
      if (image.current?.getAttribute('src') === url) image.current.removeAttribute('src');
      URL.revokeObjectURL(url);
      url = undefined;
    }
    const cancel = () => { abort.abort(); release(); };
    stopPreview.current = cancel;
    signal.addEventListener('abort', release, { once: true });
    void read(selection, signal).then(({ blob }) => {
      if (!current()) return;
      url = URL.createObjectURL(blob);
      setPreview({ selection, url });
    }).catch((failure: unknown) => {
      const error = requests.error(failure, current);
      if (error) setPreview({ selection, error });
    });
    return () => {
      cancel();
      if (stopPreview.current === cancel) stopPreview.current = undefined;
    };
  }, [selection, read, requests, attempt]);

  function reset() {
    cancelDownload();
    setActiveDownload(undefined);
    setDownloadError('');
  }

  async function download(action: string, load: DrawingDownload) {
    if (downloadRequest.current) return;
    const { abort, signal, current } = requests.begin();
    if (!current()) return;
    downloadRequest.current = abort;
    setDownloadError('');
    setActiveDownload(action);
    try {
      const { blob, filename } = await load(signal);
      if (!current()) return;
      releaseDownload.current?.();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      function release() {
        URL.revokeObjectURL(url);
        window.clearTimeout(timer);
        signal.removeEventListener('abort', release);
        if (releaseDownload.current === release) releaseDownload.current = undefined;
      }
      const timer = window.setTimeout(release, 1000);
      releaseDownload.current = release;
      signal.addEventListener('abort', release, { once: true });
      try { link.click(); } catch (failure) { release(); throw failure; }
    } catch (failure) {
      const message = requests.error(failure, current);
      if (message && drawingAccessFailure(failure)) {
        stopPreview.current?.();
        releaseDownload.current?.();
        closeButton.current?.focus();
        if (selection !== undefined) setPreview({ selection, error: message });
        else setDownloadError(message);
      } else if (message) setDownloadError(message);
    } finally {
      if (downloadRequest.current === abort) {
        downloadRequest.current = null;
        if (current()) setActiveDownload(undefined);
      }
    }
  }

  const showing = preview?.selection === selection && !requests.scopeSignal?.aborted ? preview : undefined;
  return { showing, image, activeDownload, downloadError, reset, download, retry() {
    setPreview(undefined);
    setAttempt(count => count + 1);
  } };
}
