import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fitLabelFrame, inspectLabelPhoto, MAX_LABEL_PHOTO_BYTES, type LabelFrame } from './label-reader-frame';
import type { UseLabelReaderOptions } from './label-scan-types';

type Scan = {
  controller: AbortController;
  stream?: MediaStream;
  video?: HTMLVideoElement;
  worker?: Worker;
  nextFrame?: number;
};

type CameraState = { phase: 'idle' | 'opening' } | { phase: 'active'; scan: Scan };

const cameraFrameEdge = 960;
const cameraIntervalMs = 150;
const cameraUnavailable = 'Камера недоступна. Выберите фото или введите код вручную.';
const readerUnavailable = 'Не удалось запустить считыватель бирки. Попробуйте ещё раз или введите код вручную.';
const photoErrors = {
  unsupported: 'Выберите фото в формате JPEG, PNG или WebP.',
  invalid: 'Не удалось прочитать размеры фото. Выберите другое изображение.',
  'too-large': 'Выберите фото до 32 мегапикселей со стороной до 8192 пикселей.',
};

function cameraError(error: unknown) {
  if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) {
    return 'Доступ к камере закрыт. Разрешите его в браузере или выберите фото.';
  }
  return cameraUnavailable;
}

function photoImage(blob: Blob, signal: AbortSignal): Promise<HTMLImageElement> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const image = new Image();
    const url = URL.createObjectURL(blob);
    function release() {
      URL.revokeObjectURL(url);
      image.onload = null;
      image.onerror = null;
      signal.removeEventListener('abort', abort);
    }
    function abort() {
      release();
      image.removeAttribute('src');
      reject(signal.reason);
    }
    image.onload = () => { release(); resolve(image); };
    image.onerror = () => { release(); reject(new Error('Изображение не открылось.')); };
    signal.addEventListener('abort', abort, { once: true });
    image.src = url;
  });
}

function captureFrame(canvas: HTMLCanvasElement, source: CanvasImageSource, width: number, height: number, photo: boolean): LabelFrame {
  const size = fitLabelFrame(width, height, photo ? undefined : cameraFrameEdge);
  if (!size) throw new Error('В кадре нет изображения.');
  if (canvas.width !== size.width) canvas.width = size.width;
  if (canvas.height !== size.height) canvas.height = size.height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Браузер не открыл обработку изображения.');
  context.clearRect(0, 0, size.width, size.height);
  context.drawImage(source, 0, 0, size.width, size.height);
  return { ...size, pixels: context.getImageData(0, 0, size.width, size.height).data, photo };
}

function decodeFrame(worker: Worker, frame: LabelFrame, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => fail(new Error('Время считывания истекло.')), frame.photo ? 7500 : 3000);
    function clean() {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      worker.removeEventListener('message', decoded);
      worker.removeEventListener('error', workerError);
      worker.removeEventListener('messageerror', workerError);
    }
    function fail(error: unknown) { clean(); reject(error); }
    function abort() { fail(signal.reason); }
    function workerError(event: Event) { event.preventDefault(); fail(new Error(readerUnavailable)); }
    function decoded({ data }: MessageEvent<string | null>) { clean(); resolve(data); }

    signal.addEventListener('abort', abort, { once: true });
    worker.addEventListener('message', decoded);
    worker.addEventListener('error', workerError);
    worker.addEventListener('messageerror', workerError);
    try { worker.postMessage(frame, [frame.pixels.buffer]); } catch (error) { fail(error); }
  });
}

function startReader(scan: Scan) {
  scan.worker = new Worker(new URL('./label-reader-worker.ts', import.meta.url), { type: 'module' });
  return scan.worker;
}

export function useLabelReader({ onDecoded }: UseLabelReaderOptions) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const current = useRef<Scan | null>(null);
  const decoded = useRef(onDecoded);
  const [camera, setCamera] = useState<CameraState>({ phase: 'idle' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const clearError = useCallback(() => setError(undefined), []);

  useLayoutEffect(() => { decoded.current = onDecoded; }, [onDecoded]);

  const release = useCallback(() => {
    const scan = current.current;
    current.current = null;
    if (!scan) return;
    scan.controller.abort();
    if (scan.nextFrame !== undefined) window.clearTimeout(scan.nextFrame);
    scan.worker?.terminate();
    scan.stream?.getTracks().forEach(track => track.stop());
    if (scan.video && scan.video.srcObject === scan.stream) scan.video.srcObject = null;
  }, []);

  const stopCamera = useCallback(() => {
    release();
    setCamera({ phase: 'idle' });
    setBusy(false);
  }, [release]);

  const complete = useCallback((scan: Scan, value: string | null, message?: string) => {
    if (current.current !== scan) return;
    stopCamera();
    setError(message);
    if (value !== null) decoded.current(value);
  }, [stopCamera]);

  useLayoutEffect(() => {
    function visibility() { if (document.hidden) stopCamera(); }
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', stopCamera);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', stopCamera);
      release();
    };
  }, [release, stopCamera]);

  async function startCamera() {
    stopCamera();
    setError(undefined);
    if (!window.isSecureContext) {
      setError('Для камеры нужен HTTPS. Выберите фото или введите код вручную.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || document.hidden) { setError(cameraUnavailable); return; }
    const scan: Scan = { controller: new AbortController() };
    current.current = scan;
    setCamera({ phase: 'opening' });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
      });
      if (current.current !== scan) { stream.getTracks().forEach(track => track.stop()); return; }
      scan.stream = stream;
      const tracks = stream.getVideoTracks();
      if (!tracks.length) { complete(scan, null, cameraUnavailable); return; }
      tracks.forEach(track => track.addEventListener('ended', () => complete(scan, null, cameraUnavailable), {
        signal: scan.controller.signal,
      }));
      setCamera({ phase: 'active', scan });
    } catch (error) { complete(scan, null, cameraError(error)); }
  }

  useEffect(() => {
    if (camera.phase !== 'active') return;
    const { scan } = camera;
    if (current.current !== scan) return;
    const video = videoRef.current;
    if (!video || !scan.stream) { complete(scan, null, cameraUnavailable); return; }
    scan.video = video;
    video.srcObject = scan.stream;
    const canvas = document.createElement('canvas');

    const scanVideo = async () => {
      try { await video.play(); } catch { complete(scan, null, cameraUnavailable); return; }
      if (current.current !== scan) return;
      try {
        const worker = startReader(scan);
        const read = async () => {
          if (current.current !== scan) return;
          if (videoRef.current !== video) { complete(scan, null); return; }
          try {
            if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth && video.videoHeight) {
              const frame = captureFrame(canvas, video, video.videoWidth, video.videoHeight, false);
              const result = await decodeFrame(worker, frame, scan.controller.signal);
              if (result !== null) { complete(scan, result); return; }
            }
            if (current.current === scan) scan.nextFrame = window.setTimeout(() => { void read(); }, cameraIntervalMs);
          } catch { complete(scan, null, readerUnavailable); }
        };
        await read();
      } catch { complete(scan, null, readerUnavailable); }
    };
    void scanVideo();
  }, [camera, complete]);

  async function readPhoto(file: File) {
    stopCamera();
    setError(undefined);
    if (!file.size || file.size > MAX_LABEL_PHOTO_BYTES) {
      setError('Выберите фото размером до 16 МиБ.');
      return;
    }
    const scan: Scan = { controller: new AbortController() };
    current.current = scan;
    setBusy(true);
    try {
      const photo = await file.arrayBuffer().then(buffer => current.current === scan ? inspectLabelPhoto(new Uint8Array(buffer)) : undefined);
      if (!photo || current.current !== scan) return;
      if (photo.status !== 'ok') { complete(scan, null, photoErrors[photo.status]); return; }
      const image = await photoImage(file.slice(0, file.size, photo.type), scan.controller.signal);
      if (current.current !== scan) return;
      const frame = captureFrame(document.createElement('canvas'), image, image.naturalWidth, image.naturalHeight, true);
      try {
        const result = await decodeFrame(startReader(scan), frame, scan.controller.signal);
        complete(scan, result, result === null ? 'На фото не найден QR-код или штрихкод Code 128.' : undefined);
      } catch { complete(scan, null, readerUnavailable); }
    } catch { complete(scan, null, 'Не удалось открыть фото. Выберите другое изображение.'); }
  }

  return { videoRef, camera: camera.phase, busy, error, startCamera, stopCamera, readPhoto, clearError };
}
