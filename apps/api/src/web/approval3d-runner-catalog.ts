import { readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { checkDirectory, separate, verifiedFile, type ProductionKitProvider } from './approval3d-production-catalog.js';
import { runnerIndex, runnerManifest, runnerTemplate, verify } from './approval3d-runner-manifest.js';
import { checkRunnerReference } from './approval3d-runner-reference.js';
import type { RunnerTemplate } from './approval3d-runner-types.js';

export interface RunnerLibrary {
  templates: readonly RunnerTemplate[];
  recheck(): Promise<void>;
  // Провайдер только для подбора размеров не даёт права на выгрузку.
  assembly?: {
    indexSha256: string;
    index: ReturnType<typeof runnerIndex>;
    manifest: ReturnType<typeof runnerManifest>;
    samples: readonly Buffer[];
  };
}

export type RunnerProvider = { read(owner: string): Promise<RunnerLibrary> };

function directory(path: string | undefined) {
  verify(path && isAbsolute(path) && path === path.trim() &&
    !/^[\\/]{2}|[\x00-\x1f]|[\\/]\.{1,2}(?:[\\/]|$)/u.test(path));
  if (process.platform === 'win32')
    verify(/^[a-z]:[\\/]/iu.test(path) && !/[:*?"<>|]|[ .](?:[\\/]|$)/u.test(path.slice(2)));
  const dir = resolve(path);
  verify(dirname(dir) !== dir);
  return dir;
}

const unavailable = () => new Error('Библиотека направляющих недоступна.');

export function runnerConfig(
  env: Record<string, string | undefined>, invites: ReadonlyMap<string, string>,
  roots: { staticRoot: string; brandFontsRoot?: string; cadObjectRoot?: string },
  kit?: ProductionKitProvider,
): RunnerProvider | undefined {
  const { PERO_APPROVAL3D_RUNNERS_DIR: path, PERO_APPROVAL3D_RUNNERS_SHA256: digest } = env;
  if (path === undefined && digest === undefined) return;
  const excluded = [roots.staticRoot, join(roots.staticRoot, 'assets'), roots.brandFontsRoot, roots.cadObjectRoot,
    env.PERO_APPROVAL3D_KIT_DIR].filter((p): p is string => !!p);
  return Object.freeze({
    async read(owner: string) {
      try {
        const allowed = () => invites.has(owner) && kit?.allowed(owner) === true;
        verify(allowed() && digest && /^[a-f0-9]{64}$/u.test(digest));
        const dir = directory(path);
        separate(dir, excluded);
        await checkDirectory(dir, excluded);
        const indexFile = await verifiedFile(join(dir, 'index.json'), digest, 4096);
        const index = runnerIndex(indexFile.bytes);
        const manifestFile = await verifiedFile(join(dir, 'manifest.json'), index.manifestSha256, 128 * 1024);
        const manifest = runnerManifest(manifestFile.bytes);
        const files = [indexFile, manifestFile];
        const names = new Set(['index.json', 'manifest.json']);
        const templates = [];
        for (const ref of manifest.references) {
          const template = runnerTemplate(index, manifest, ref);
          const name = 'runner-' + template.nominalMm + '.b3d';
          const sample = await verifiedFile(join(dir, name), ref.sha256, ref.bytes);
          verify(sample.bytes.length === ref.bytes);
          checkRunnerReference(sample.bytes, manifest, ref);
          templates.push(template);
          names.add(name);
          files.push(sample);
        }
        async function recheck() {
          try {
            await checkDirectory(dir, excluded);
            const entries = await readdir(dir);
            verify(entries.length === names.size && entries.every(name => names.has(name)));
            await Promise.all(files.map(file => file.recheck()));
            verify(allowed());
          } catch { throw unavailable(); }
        }
        await recheck();
        return {
          templates: templates.sort((a, b) => a.nominalMm - b.nominalMm), recheck,
          // Образцы идут в порядке паспорта, независимо от сортировки вариантов для формы.
          assembly: { indexSha256: digest, index, manifest, samples: files.slice(2).map(file => file.bytes) },
        };
      } catch { throw unavailable(); }
    },
  });
}
