import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

function ensure(valid: unknown): asserts valid {
  if (!valid) throw new Error('Проверьте настройку PERO_APPROVAL3D_KIT и состав библиотеки.');
}

export async function resolvedPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT' || parent === path) throw error;
    return join(await resolvedPath(parent), basename(path));
  }
}

function inside(parent: string, child: string) {
  const name = relative(parent, child);
  return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep);
}

export function separate(dir: string, excluded: string[]) {
  ensure(excluded.every(other => !inside(dir, other) && !inside(other, dir)));
}

export async function checkDirectory(dir: string, excluded: string[]) {
  // Проверяем всю цепочку от корня до обращения к файлам, в том числе
  // точки соединения Windows и ссылки на каталог из статики сайта.
  const paths = [];
  for (let path = dir; dirname(path) !== path; path = dirname(path)) paths.push(path);
  for (const path of paths.reverse()) ensure((await lstat(path)).isDirectory());
  ensure(relative(dir, await realpath(dir)) === '');
  separate(dir, await Promise.all(excluded.map(resolvedPath)));
}

export function unchanged(initial: BigIntStats, current: BigIntStats) {
  ensure(current.isFile() && current.nlink === 1n && initial.dev === current.dev && initial.ino === current.ino &&
    initial.size === current.size && initial.ctimeNs === current.ctimeNs && initial.mtimeNs === current.mtimeNs);
}

export async function verifiedFile(path: string, expected: string, limit: number) {
  const before = await lstat(path, { bigint: true });
  ensure(before.isFile() && before.nlink === 1n && before.size > 0 && before.size <= limit);
  ensure(relative(path, await realpath(path)) === '');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    unchanged(before, await file.stat({ bigint: true }));
    // Не читаем сверх проверенного размера даже при росте открытого файла.
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      ensure(bytesRead > 0);
      offset += bytesRead;
    }
    unchanged(before, await file.stat({ bigint: true }));
    const recheck = async () => unchanged(before, await lstat(path, { bigint: true }));
    await recheck();
    ensure(createHash('sha256').update(bytes).digest('hex') === expected);
    return { bytes, recheck };
  } finally {
    await file.close();
  }
}
