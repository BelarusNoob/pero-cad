import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Scene } from './types.js';
import type { CadImportJob } from './cad-store.js';

const run = promisify(execFile);
const converterFile = fileURLToPath(new URL('./cad-import-cli.ts', import.meta.url));
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const maxSceneBytes = 32 * 1024 * 1024;
const maxGlbBytes = 96 * 1024 * 1024;
const conversionFailure = 'Конвертация B3D не завершилась. Попробуйте загрузить файл ещё раз.';

export type CadImportResult = { scene: Scene; glb: Buffer } | { error: string };
export type CadImportConvert = (job: CadImportJob) => Promise<CadImportResult>;

function converterEnvironment() {
  const keys = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'];
  return Object.fromEntries(keys.flatMap(key => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value]];
  }));
}

async function smallFile(path: string, limit: number) {
  const info = await stat(path);
  if (!info.isFile() || info.size === 0 || info.size > limit) throw new Error('Недопустимый артефакт импорта.');
  return readFile(path);
}

export function createCadImportConverter(): CadImportConvert {
  return async job => {
    if (job.sourceFormat !== 'b3d') return { error: 'Импорт этого формата пока недоступен.' };
    let folder: string | undefined;
    try {
      folder = await mkdtemp(join(tmpdir(), 'pero-cad-import-'));
      await writeFile(join(folder, 'source.b3d'), job.source, { flag: 'wx', mode: 0o600 });
      const { stdout } = await run(process.execPath, [
        '--max-old-space-size=384', '--import', 'tsx', converterFile, folder, job.sourceName,
      ], {
        env: converterEnvironment(),
        cwd: root,
        timeout: 60_000,
        killSignal: 'SIGKILL',
        windowsHide: true,
        maxBuffer: 8_192,
      });
      const status = JSON.parse(stdout) as { error?: unknown; ok?: unknown };
      if (typeof status.error === 'string') return { error: status.error };
      if (status.ok !== true) return { error: conversionFailure };

      const [sceneBytes, glb] = await Promise.all([
        smallFile(join(folder, 'scene.json'), maxSceneBytes),
        smallFile(join(folder, 'model.glb'), maxGlbBytes),
      ]);
      if (glb.subarray(0, 4).toString('ascii') !== 'glTF') return { error: conversionFailure };
      return { scene: JSON.parse(sceneBytes.toString('utf8')) as Scene, glb };
    } catch {
      return { error: conversionFailure };
    } finally {
      if (folder) {
        const workdir = folder;
        await Promise.all(['source.b3d', 'scene.json', 'model.glb'].map(file =>
          rm(join(workdir, file), { force: true }).catch(() => undefined)));
        await rmdir(workdir).catch(() => undefined);
      }
    }
  };
}
