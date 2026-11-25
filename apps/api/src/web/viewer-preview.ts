import { Worker } from 'node:worker_threads';
import type { Scene } from './types.js';

/** Keep the queue and HTTP handlers responsive during a cache miss on a published revision. */
export function deriveViewerPreview(scene: Scene, archived: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./viewer-preview-worker.mjs', import.meta.url), {
      execArgv: ['--import', 'tsx'], workerData: { scene, archived },
    });
    worker.once('message', (bytes: Uint8Array) => resolve(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('Не удалось построить предпросмотр редакции.')));
  });
}
