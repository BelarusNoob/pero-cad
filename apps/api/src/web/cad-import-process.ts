import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readSkpPreview } from '../../../../packages/web-model/src/skp-preview.js';
import { WebError, type Scene } from './types.js';
import type { CadImportOutcome, CadStreamImportJob } from './cad-store.js';

const run = promisify(execFile);
const b3dConverter = fileURLToPath(new URL('./cad-import-cli.ts', import.meta.url));
const b3dDocumentName = 'document.b3d.raw';
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const maxSceneBytes = 32 * 1024 * 1024;
const maxGlbBytes = 96 * 1024 * 1024;
const skpAddressSpace = 1_536 * 1024 * 1024;
const defaultSkpConverter = process.platform === 'win32'
  ? join(root, 'crates', 'skp-import', 'target', 'release', 'pero-skp-import.exe')
  : 'pero-skp-import';

export type CadImportResult = CadImportOutcome;
export type CadImportConvert = (job: CadStreamImportJob) => Promise<CadImportResult>;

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

function skpFailure(failure: unknown) {
  const error = failure as { stderr?: unknown; code?: unknown };
  if (error?.code === 'ENOENT') return 'Конвертер SKP временно недоступен на сервере.';
  if (typeof error?.stderr !== 'string') return undefined;
  const message = /^SKP: ([^\r\n\x00-\x1F]{1,320})/u.exec(error.stderr.trim())?.[1];
  return message ? 'Не удалось прочитать SKP. ' + message : undefined;
}

export function createCadImportConverter(skpConverter = process.env.BAZIS_SKP_IMPORTER || defaultSkpConverter): CadImportConvert {
  return async job => {
    const skp = job.sourceFormat === 'skp';
    const inputName = skp ? 'source.skp' : 'source.b3d';
    const fallback = skp
      ? 'Конвертация SKP не завершилась. Проверьте файл и попробуйте ещё раз.'
      : 'Конвертация B3D не завершилась. Попробуйте загрузить файл ещё раз.';
    let folder: string | undefined;
    try {
      try {
        folder = await mkdtemp(join(tmpdir(), 'pero-cad-import-'));
        const input = join(folder, inputName);
        if (Buffer.isBuffer(job.source)) await writeFile(input, job.source, { flag: 'wx', mode: 0o600 });
        else await pipeline(job.source, createWriteStream(input, { flags: 'wx', mode: 0o600 }));
      } catch {
        throw new WebError(503, 'Хранилище CAD временно недоступно.');
      }
      const input = join(folder, inputName), scenePath = join(folder, 'scene.json'), glbPath = join(folder, 'model.glb');
      const skpArgs = [input, glbPath, scenePath, job.sourceName];
      const b3dArgs = ['--max-old-space-size=384', '--import', 'tsx', b3dConverter, folder, job.sourceName, join(folder, b3dDocumentName)];
      const command = !skp ? { file: process.execPath, args: b3dArgs }
        : process.platform === 'linux'
          ? { file: '/usr/bin/prlimit', args: [`--as=${skpAddressSpace}`, '--cpu=90', '--', skpConverter, ...skpArgs] }
          : { file: skpConverter, args: skpArgs };
      const { stdout } = await run(command.file, command.args, {
        env: converterEnvironment(),
        cwd: root,
        timeout: skp ? 110_000 : 60_000,
        killSignal: 'SIGKILL',
        windowsHide: true,
        maxBuffer: 8_192,
      });
      if (!skp) {
        const status = JSON.parse(stdout) as { error?: unknown; ok?: unknown; storageUnavailable?: unknown };
        if (status.storageUnavailable === true) throw new WebError(503, 'Хранилище CAD временно недоступно.');
        if (typeof status.error === 'string') return { error: status.error };
        if (status.ok !== true) return { error: fallback };
      }

      const [sceneBytes, glb] = await Promise.all([
        smallFile(scenePath, maxSceneBytes), smallFile(glbPath, maxGlbBytes),
      ]);
      if (glb.subarray(0, 4).toString('ascii') !== 'glTF') return { error: fallback };
      const scene = skp ? readSkpPreview(sceneBytes, glb) : JSON.parse(sceneBytes.toString('utf8')) as Scene;
      return skp ? { scene, glb } : { scene, glb, nativeMotionsRead: true };
    } catch (failure) {
      if (failure instanceof WebError && failure.statusCode === 503) throw failure;
      return { error: (skp && skpFailure(failure)) || fallback };
    } finally {
      if (folder) {
        const workdir = folder;
        await Promise.all([inputName, 'scene.json', 'model.glb', b3dDocumentName].map(file =>
          rm(join(workdir, file), { force: true }).catch(() => undefined)));
        await rmdir(workdir).catch(() => undefined);
      }
    }
  };
}
