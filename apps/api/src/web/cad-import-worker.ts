import type { CadImportConvert } from './cad-import-process.js';
import type { CadStore } from './cad-store.js';
import { WebError } from './types.js';

export function createCadImportWorker(store: CadStore, convert: CadImportConvert) {
  let stopping = false;
  let active: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  async function drain() {
    while (!stopping) {
      const job = await store.claimImport(true);
      if (!job) return;
      const result = await convert(job).catch(error => {
        if (error instanceof WebError && error.statusCode === 503) return store.retryStorageFailure(job, error);
        return { error: 'Конвертация модели прервана.' };
      }).finally(() => {
        if (!Buffer.isBuffer(job.source)) job.source.destroy();
      });
      await store.finishImport(job, result);
    }
  }

  function wake() {
    if (active || stopping) return;
    active = drain().catch(() => {
      console.error('CAD: обработка задания импорта прервана.');
    }).finally(() => { active = undefined; });
  }

  return {
    wake,
    start() {
      if (timer) return;
      timer = setInterval(wake, 1_000).unref();
      wake();
    },
    async stop() {
      stopping = true;
      clearInterval(timer);
      await active;
    },
  };
}
