import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { readKnowledgeIndex, type KnowledgeIndex, type KnowledgeMode } from './approval3d-knowledge-index.js';
import { makerConfig, type MakerProvider } from './approval3d-maker-config.js';
import { checkDirectory, separate, unchanged } from './approval3d-production-catalog.js';

export type KnowledgeProvider = {
  readonly maker?: MakerProvider;
  readonly mode: KnowledgeMode | undefined;
  allowed(owner: string): boolean;
  read(owner: string): Promise<KnowledgeIndex>;
};

function permitted(handles: string | undefined, invites: ReadonlyMap<string, string>) {
  const owners = new Set<string>();
  for (const entry of (handles ?? '').split(',')) {
    const handle = entry.trim();
    const key = 'employee:' + handle;
    if (!/^[\p{L}\p{N}_.-]{1,80}$/u.test(handle) || owners.has(key) || !invites.has(key)) return;
    owners.add(key);
  }
  return owners;
}

function localFile(path: string | undefined) {
  if (!path || !isAbsolute(path) || path !== path.trim() || /^[\\/]{2}|[\x00-\x1f]|[\\/]\.{1,2}(?:[\\/]|$)/u.test(path)) return;
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/iu.test(path) || /[:*?"<>|]|[ .](?:[\\/]|$)/u.test(path.slice(2)))) return;
  return resolve(path);
}

export function knowledgeConfig(
  env: Record<string, string | undefined>, invites: ReadonlyMap<string, string>,
  roots: { staticRoot: string; brandFontsRoot?: string; cadObjectRoot?: string },
): KnowledgeProvider | undefined {
  const { PERO_APPROVAL3D_KNOWLEDGE_FILE: path, PERO_APPROVAL3D_KNOWLEDGE_SHA256: sha256,
    PERO_APPROVAL3D_KNOWLEDGE_MODE: setting, PERO_APPROVAL3D_KNOWLEDGE_OWNERS: handles } = env;
  // Даже неполная настройка выбирает закрытый источник. Не переключаем пилот на общую библиотеку.
  if ([path, sha256, setting, handles].every(value => value === undefined)) return;
  const mode = setting === 'library' || setting === 'pilot' ? setting : undefined;
  const file = localFile(path);
  const owners = permitted(handles, invites);
  const allowed = (owner: string) => owners?.has(owner) === true && invites.has(owner);
  const excluded = [roots.staticRoot, join(roots.staticRoot, 'assets'), roots.brandFontsRoot, roots.cadObjectRoot]
    .filter((name): name is string => !!name);
  const provider: KnowledgeProvider = {
    mode, allowed,
    async read(owner: string) {
      try {
        if (!allowed(owner) || !file || !mode || !sha256 || !/^[0-9a-f]{64}$/u.test(sha256)) throw new Error();
        const dir = dirname(file);
        separate(dir, excluded);
        await checkDirectory(dir, excluded);
        const before = await lstat(file, { bigint: true });
        if (!before.isFile() || before.nlink !== 1n || relative(file, await realpath(file)) !== '') throw new Error();
        const index = await readKnowledgeIndex({ file, sha256, mode });
        await checkDirectory(dir, excluded);
        unchanged(before, await lstat(file, { bigint: true }));
        return index;
      } catch {
        throw new Error('Справочник образцов недоступен.');
      }
    },
  };
  return Object.freeze({ ...provider, maker: makerConfig(env, provider, excluded, localFile) });
}
