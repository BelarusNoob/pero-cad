import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import type { KnowledgeIndex, KnowledgeMode } from './approval3d-knowledge-types.js';
import { validateCards } from './approval3d-knowledge-validate.js';

export { codes } from './approval3d-knowledge-codes.js';
export type { KnowledgeMode, KnowledgeIndex, KnowledgeCard } from './approval3d-knowledge-types.js';

type Source = { sha256: string; mode: KnowledgeMode };
const maxBytes = 20 * 1024 ** 2;

// Результат разделяют все запросы. Глубина к этому моменту уже проверена.
function freezeTree(value: unknown) {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) freezeTree(item);
  } else {
    for (const item of Object.values(value)) freezeTree(item);
  }
  Object.freeze(value);
}

export function parseKnowledgeIndex(bytes: Buffer, { mode, sha256 }: Source): KnowledgeIndex {
  try {
    if (bytes.length > maxBytes || (mode !== 'library' && mode !== 'pilot')
      || createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error();
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const index = { mode, cards: validateCards(text, mode) };
    freezeTree(index);
    return index;
  } catch {
    throw new Error('Индекс недоступен');
  }
}

type FileSource = Source & { file: string };
let cache: (FileSource & { status: BigIntStats; index: Promise<KnowledgeIndex> }) | undefined;

function sameFile(a: BigIntStats, b: BigIntStats) {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.birthtimeNs === b.birthtimeNs;
}

async function load(source: FileSource, status: BigIntStats) {
  // На Windows этих флагов может не быть. Везде сверяем открытый файл с lstat.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(source.file, flags);
  try {
    if (!sameFile(status, await handle.stat({ bigint: true }))) throw new Error();
    // Файл может расти во время чтения. Ограничиваем и само выделение памяти.
    const bytes = Buffer.allocUnsafe(Number(status.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error();
      offset += bytesRead;
    }
    const index = parseKnowledgeIndex(bytes, source);
    if (!sameFile(status, await handle.stat({ bigint: true }))
      || !sameFile(status, await lstat(source.file, { bigint: true }))) throw new Error();
    return index;
  } finally {
    await handle.close();
  }
}

export async function readKnowledgeIndex({ file, sha256, mode }: FileSource): Promise<KnowledgeIndex> {
  try {
    if (!isAbsolute(file)) throw new Error();
    const status = await lstat(file, { bigint: true });
    if (!status.isFile() || status.nlink !== 1n || status.size > maxBytes) throw new Error();
    // Параллельные запросы одной версии разделяют единственный разбор.
    if (!cache || file !== cache.file || sha256 !== cache.sha256 || mode !== cache.mode
      || !sameFile(status, cache.status)) {
      cache = { file, sha256, mode, status, index: load({ file, sha256, mode }, status) };
    }
    return await cache.index;
  } catch {
    cache = undefined;
    throw new Error('Индекс недоступен');
  }
}
