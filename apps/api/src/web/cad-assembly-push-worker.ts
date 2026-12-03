import type { CadAssemblyPushStore } from './cad-assembly-push-store.js';
import type { AssemblyPushOptions } from './cad-assembly-push-transport.js';

export function createCadAssemblyPushWorker(store: CadAssemblyPushStore, options: AssemblyPushOptions) {
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;
  let nextCleanup = 0;

  async function drain() {
    if (Date.now() >= nextCleanup) {
      await store.removeExpired();
      nextCleanup = Date.now() + 60_000;
    }
    for (let count = 0; count < 12 && !stopping; count++) {
      if (!await store.deliverNext(options)) break;
    }
  }

  function wake() {
    if (active || stopping) return;
    active = drain().catch(() => {
      console.error('Уведомления сборщика: очередь временно недоступна.');
    }).finally(() => { active = undefined; });
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(wake, options.pollIntervalMs ?? 1000).unref();
      wake();
    },
    async stop() {
      stopping = true;
      clearInterval(timer);
      await active;
    },
  };
}
