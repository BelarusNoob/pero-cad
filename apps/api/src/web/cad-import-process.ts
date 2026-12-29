import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readSkpPreview } from '../../../../packages/web-model/src/skp-preview.js';
import { WebError, type Scene } from './types.js';
import { CAD_RESUMABLE_LIMIT, type CadImportOutcome, type CadStreamImportJob } from './cad-store.js';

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
export type CadNativeCameraReader = (source: CadStreamImportJob['source']) => Promise<
  { referenceView: NonNullable<Scene['referenceView']> | null } | { error: string }
>;

const sourceLimit = new Error('Размер сохранённого B3D выходит за допустимые пределы.');

function converterEnvironment() {
  const keys = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'];
  return Object.fromEntries(keys.flatMap(key => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value]];
  }));
}

function runBounded(file: string, args: string[], timeout: number, signal?: AbortSignal) {
  return run(file, args, { env: converterEnvironment(), cwd: root, signal, timeout, killSignal: 'SIGKILL',
    windowsHide: true, maxBuffer: 8_192 });
}

function runB3d(folder: string, sourceName: string, mode: 'import' | 'camera' = 'import', signal?: AbortSignal) {
  return runBounded(process.execPath, ['--max-old-space-size=384', '--import', 'tsx', b3dConverter, folder,
    sourceName, join(folder, b3dDocumentName), mode], 60_000, signal);
}

function b3dStatus(stdout: string) {
  const status = JSON.parse(stdout) as { error?: unknown; ok?: unknown; storageUnavailable?: unknown; referenceView?: unknown };
  if (status.storageUnavailable === true) throw new WebError(503, 'Хранилище CAD временно недоступно.');
  return status;
}

async function spoolInput(source: CadStreamImportJob['source'], input: string, limit?: number) {
  if (Buffer.isBuffer(source)) {
    if (limit !== undefined && source.length > limit) throw sourceLimit;
    await writeFile(input, source, { flag: 'wx', mode: 0o600 });
    return;
  }
  const output = createWriteStream(input, { flags: 'wx', mode: 0o600 });
  if (limit === undefined) {
    await pipeline(source, output);
    return;
  }
  let bytes = 0;
  const bounded = new Transform({ transform(chunk: Buffer, _, write) {
    bytes += chunk.length;
    if (bytes > limit) write(sourceLimit);
    else write(null, chunk);
  } });
  await pipeline(source, bounded, output);
}

async function withStagedSource<T>(source: CadStreamImportJob['source'], inputName: string,
  use: (folder: string) => Promise<T>, limit?: number): Promise<T> {
  let folder: string | undefined;
  try {
    try {
      folder = await mkdtemp(join(tmpdir(), 'pero-cad-import-'));
      await spoolInput(source, join(folder, inputName), limit);
    } catch (failure) {
      if (failure === sourceLimit) throw failure;
      throw new WebError(503, 'Хранилище CAD временно недоступно.');
    }
    return await use(folder);
  } finally {
    if (folder) {
      const workdir = folder;
      await Promise.all([inputName, 'scene.json', 'model.glb', b3dDocumentName].map(file =>
        rm(join(workdir, file), { force: true }).catch(() => undefined)));
      await rmdir(workdir).catch(() => undefined);
    }
  }
}

function isNativeCamera(value: unknown): value is NonNullable<Scene['referenceView']> {
  if (!value || typeof value !== 'object') return false;
  const view = value as Partial<NonNullable<Scene['referenceView']>>;
  return view.flipDepth === true && view.perspectiveOnly === true && Array.isArray(view.direction) && view.direction.length === 3 &&
    view.direction.every(coordinate => typeof coordinate === 'number' && Number.isFinite(coordinate)) &&
    Math.abs(Math.hypot(...view.direction) - 1) <= 1e-6;
}

export function createCadNativeCameraReader(): CadNativeCameraReader {
  const fallback = 'Чтение сохранённого ракурса B3D не завершилось. Попробуйте ещё раз.';
  return async source => {
    try {
      return await withStagedSource(source, 'source.b3d', async folder => {
        const { stdout } = await runB3d(folder, 'Сохранённый ракурс', 'camera');
        const { error, ok, referenceView } = b3dStatus(stdout);
        if (typeof error === 'string') return { error };
        if (ok === true && (referenceView === null || isNativeCamera(referenceView))) return { referenceView };
        return { error: fallback };
      }, CAD_RESUMABLE_LIMIT);
    } catch (failure) {
      if (failure instanceof WebError && failure.statusCode === 503) throw failure;
      return { error: failure === sourceLimit ? sourceLimit.message : fallback };
    }
  };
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

export function createCadImportConverter(skpConverter = process.env.BAZIS_SKP_IMPORTER || defaultSkpConverter, signal?: AbortSignal): CadImportConvert {
  return async job => {
    const skp = job.sourceFormat === 'skp';
    const inputName = skp ? 'source.skp' : 'source.b3d';
    const fallback = skp
      ? 'Конвертация SKP не завершилась. Проверьте файл и попробуйте ещё раз.'
      : 'Конвертация B3D не завершилась. Попробуйте загрузить файл ещё раз.';
    try {
      return await withStagedSource(job.source, inputName, async folder => {
        const input = join(folder, inputName), scenePath = join(folder, 'scene.json'), glbPath = join(folder, 'model.glb');
        if (skp) {
          const args = [input, glbPath, scenePath, job.sourceName];
          if (process.platform === 'linux') {
            await runBounded('/usr/bin/prlimit', [`--as=${skpAddressSpace}`, '--cpu=90', '--', skpConverter, ...args], 110_000, signal);
          } else await runBounded(skpConverter, args, 110_000, signal);
        } else {
          const { stdout } = await runB3d(folder, job.sourceName, 'import', signal);
          const status = b3dStatus(stdout);
          if (typeof status.error === 'string') return { error: status.error };
          if (status.ok !== true) return { error: fallback };
        }
        const [sceneBytes, glb] = await Promise.all([
          smallFile(scenePath, maxSceneBytes), smallFile(glbPath, maxGlbBytes),
        ]);
        if (glb.subarray(0, 4).toString('ascii') !== 'glTF') return { error: fallback };
        const scene = skp ? readSkpPreview(sceneBytes, glb) : JSON.parse(sceneBytes.toString('utf8')) as Scene;
        return skp ? { scene, glb } : { scene, glb, nativeMotionsRead: true, nativeCameraRead: true };
      });
    } catch (failure) {
      if (failure instanceof WebError && failure.statusCode === 503) throw failure;
      return { error: (skp && skpFailure(failure)) || fallback };
    }
  };
}
