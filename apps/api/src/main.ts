/* main: запуск API. В dev-режиме (DEV_EMBED_WORKER=1) в этом же процессе
 * крутится и worker (нужен настроенный OpenCode runtime), чтобы установка
 * была одной командой. */

import pg from 'pg';
import {
  applyPartDecor, changeWebMaterial, compileWebModel, demoWebSpec, designWebFurniture, finishOptions, listWebModels,
  loadPublishedRates, materialOptions, reviewBuiltArtifact,
} from '@bazis/web-model';
import { config, loadEnv, ROOT_DIR } from './config.js';
import { buildApp } from './app.js';
import { migrate } from '@bazis/storage';
import { join } from 'node:path';
import { webConfig } from './web/config.js';
import { createCadImportConverter } from './web/cad-import-process.js';
import { b3dExport } from './web/export.js';

async function main() {
  const cfg = config();
  const env = loadEnv();
  const { exporter, ...site } = webConfig(env, ROOT_DIR, cfg.publicApiUrl);
  const pool = new pg.Pool({ ...cfg.postgres, max: 10 });
  // Разрыв соединения (рестарт БД, truncate) не должен валить процесс.
  pool.on('error', (e) => console.error('api pool:', e.message));
  await migrate(pool, join(ROOT_DIR, 'packages/storage/migrations'));

  let onTurn: ((turnId: string, projectId: string, ws: string) => Promise<void>) | undefined;
  let stopEmbeddedWorker: (() => void) | undefined;
  if (process.env.DEV_EMBED_WORKER === '1') {
    const { createWorkerLoop } = await import('../../worker/src/loop.js');
    const { createPlanner } = await import('../../worker/src/planner-factory.js');
    const { planner, describe } = createPlanner(pool, env);
    const loop = createWorkerLoop({ pool, planner });
    onTurn = (turnId, projectId) => loop.kick(turnId, projectId);
    stopEmbeddedWorker = () => loop.stop();
    void loop.start();
    console.log(`встроенный worker запущен (планировщик: ${describe})`);
  }

  const app = await buildApp({
    cfg, pool, onTurnAccepted: onTurn,
    web: {
      ...site,
      convertCadImport: createCadImportConverter(env.BAZIS_SKP_IMPORTER),
      demoRecipeVersion: 3, // Версия геометрии и правил расчёта публичного образца.
      runtime: {
        plan: designWebFurniture, demo: demoWebSpec, listModels: listWebModels, reviewArtifact:reviewBuiltArtifact,
        compile: async (spec, usePublishedRates) => compileWebModel(spec, usePublishedRates ? await loadPublishedRates(env) : undefined),
        changeMaterial: changeWebMaterial,
        applyPartDecor: (spec, request) => {
          const outcome = applyPartDecor(spec, request);
          if (outcome.kind !== 'propose') throw new Error(outcome.text);
          return { spec: outcome.spec, text: outcome.text };
        },
        materials: () => [...materialOptions(), ...finishOptions()],
        exportB3d: b3dExport(exporter),
      },
    },
  });
  await app.listen({ port: cfg.apiPort, host: cfg.apiHost });
  console.log(`BAZIS AI API слушает http://${cfg.apiHost}:${cfg.apiPort} (worker ${process.env.DEV_EMBED_WORKER === '1' ? 'встроен' : 'отдельный процесс'})`);

  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    stopEmbeddedWorker?.();
    try {
      await app.close();
      await pool.end();
    } catch (error) {
      console.error('Ошибка остановки API:', error);
      process.exitCode = 1;
    }
  }
  process.once('SIGINT', () => void close());
  process.once('SIGTERM', () => void close());
}

main().catch((e) => {
  console.error('api не поднялся:', e);
  process.exit(1);
});
