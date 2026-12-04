import type { CadImportConvert } from './cad-import-process.js';
import type { CadStore } from './cad-store.js';
import { WebError } from './types.js';

export function createCadImportGate() {
  let busy = false;
  let next: (() => void) | undefined;

  function run<T>(task: () => Promise<T>): Promise<T> {
    busy = true;
    return Promise.resolve().then(task).finally(() => {
      busy = false;
      const resume = next;
      next = undefined;
      resume?.();
    });
  }

  return {
    tryRun<T>(task: () => Promise<T>) {
      return busy ? undefined : run(task);
    },
    queue<T>(task: () => Promise<T>): Promise<T> | undefined {
      if (!busy) return run(task);
      if (next) return;
      return new Promise<T>((resolve, reject) => {
        next = () => { void run(task).then(resolve, reject); };
      });
    },
  };
}

export function createCadImportWorker(store: Pick<CadStore, 'claimImport' | 'finishImport' | 'retryStorageFailure'>,
  convert: CadImportConvert, gate = createCadImportGate()) {
  let stopping = false;
  let active: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  async function importNext() {
    const job = await store.claimImport(true);
    if (!job) return false;
    const result = await convert(job).catch(error => {
      if (error instanceof WebError && error.statusCode === 503) return store.retryStorageFailure(job, error);
      return { error: 'Конвертация модели прервана.' };
    }).finally(() => {
      if (!Buffer.isBuffer(job.source)) job.source.destroy();
    });
    await store.finishImport(job, result);
    return true;
  }

  async function drain() {
    while (!stopping) {
      const pending = gate.tryRun(importNext);
      if (!pending || !await pending) return;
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
