import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, relative } from 'node:path';
import type { MakerCard } from '../../../../scripts/approval3d/knowledge-maker.js';
import type { KnowledgeProvider } from './approval3d-knowledge-config.js';
import { makerMaxBytes, parseMakerIndex } from './approval3d-maker-index.js';
import { checkDirectory, separate, unchanged } from './approval3d-production-catalog.js';

export type MakerProvider = {
  read(owner: string): Promise<readonly MakerCard[]>;
  allowed(owner: string): boolean;
};

async function load(file: string, sha256: string, before: BigIntStats) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    unchanged(before, await handle.stat({ bigint: true }));
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error();
      offset += bytesRead;
    }
    unchanged(before, await handle.stat({ bigint: true }));
    return parseMakerIndex(bytes, sha256);
  } finally {
    await handle.close();
  }
}

export function makerConfig(
  env: Record<string, string | undefined>, knowledge: KnowledgeProvider, excluded: string[],
  localFile: (path?: string) => string | undefined,
): MakerProvider | undefined {
  const { PERO_APPROVAL3D_MAKER_FILE: path, PERO_APPROVAL3D_MAKER_SHA256: sha256 } = env;
  if (path === undefined && sha256 === undefined) return;
  const file = localFile(path);
  const allowed = (owner: string) => knowledge.mode === 'library' && knowledge.allowed(owner);
  let cache: { status: BigIntStats; cards: Promise<readonly MakerCard[]> } | undefined;

  return Object.freeze({
    allowed,
    async read(owner: string) {
      if (!allowed(owner)) throw new Error('Сведения о фурнитуре недоступны.');
      try {
        if (!file || !sha256 || !/^[0-9a-f]{64}$/u.test(sha256)) throw new Error();
        // При потере основной библиотеки дополнительный источник тоже закрыт.
        if ((await knowledge.read(owner)).mode !== 'library') throw new Error();
        const dir = dirname(file);
        separate(dir, excluded);
        await checkDirectory(dir, excluded);
        const status = await lstat(file, { bigint: true });
        if (!status.isFile() || status.nlink !== 1n || status.size <= 0 || status.size > makerMaxBytes
          || relative(file, await realpath(file)) !== '') throw new Error();
        // На одну конфигурацию храним одну версию. Параллельные чтения делят одну загрузку.
        if (cache) {
          try { unchanged(cache.status, status); } catch { cache = undefined; }
        }
        cache ??= { status, cards: load(file, sha256, status) };
        const cards = await cache.cards;
        await checkDirectory(dir, excluded);
        unchanged(status, await lstat(file, { bigint: true }));
        if (!allowed(owner)) throw new Error();
        return cards;
      } catch {
        cache = undefined;
        throw new Error('Сведения о фурнитуре недоступны.');
      }
    },
  });
}
