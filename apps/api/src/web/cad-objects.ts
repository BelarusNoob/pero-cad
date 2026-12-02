import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { WebError, type Scene } from './types.js';

const windows = process.platform === 'win32';
const digestPattern = /^[0-9a-f]{64}$/u;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const blockSize = 1024 * 1024;

function unavailable() {
  return new WebError(503, 'Хранилище CAD временно недоступно.');
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function requireDigest(digest: string) {
  if (typeof digest !== 'string' || digest.length !== 64 || !digestPattern.test(digest)) throw unavailable();
}

export async function resolvedPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (!hasCode(error, 'ENOENT') || parent === path) throw error;
    return join(await resolvedPath(parent), basename(path));
  }
}

async function syncDirectory(path: string) {
  // Node на Windows синхронизирует файл, но не открывает каталог для fsync.
  if (windows) return;
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function syncNewDirectories(root: string, firstCreated: string) {
  const last = dirname(firstCreated);
  for (let path = dirname(root); ; path = dirname(path)) {
    await syncDirectory(path);
    if (path === last) return;
  }
}

async function openRegular(path: string) {
  const before = await lstat(path);
  if (!before.isFile()) throw unavailable();
  const file = await open(path, readFlags);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) throw unavailable();
    return { file, size: info.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function* fileBlocks(file: FileHandle, size: number) {
  const block = Buffer.allocUnsafe(Math.min(blockSize, size));
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await file.read(block, 0, Math.min(block.length, size - offset), offset);
    if (!bytesRead) throw unavailable();
    yield block.subarray(0, bytesRead);
    offset += bytesRead;
  }
  if ((await file.stat()).size !== size) throw unavailable();
}

async function readVerified(path: string, digest: string): Promise<Buffer> {
  const { file } = await openRegular(path);
  try {
    const data = await file.readFile();
    if (sha256(data) !== digest) throw unavailable();
    return data;
  } finally {
    await file.close();
  }
}

async function openVerified(path: string, digest: string) {
  const source = await openRegular(path);
  try {
    const hash = createHash('sha256');
    for await (const block of fileBlocks(source.file, source.size)) hash.update(block);
    if (hash.digest('hex') !== digest) throw unavailable();
    return source;
  } catch (error) {
    await source.file.close();
    throw error;
  }
}

async function installObject(temporary: string, path: string, digest: string) {
  try {
    await link(temporary, path);
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
    const { file } = await openVerified(path, digest);
    await file.close();
  }
}

async function publishObject(directory: string, path: string, digest: string, data: Buffer) {
  const temporary = join(directory, `.pending-${randomUUID()}`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await installObject(temporary, path, digest);
  } finally {
    await unlink(temporary);
  }
}

// В корне тома объекты именуются полным SHA-256 в нижнем регистре.
// Соседние .pending-* не входят в опубликованное хранилище.
export class CadObjects {
  constructor(private readonly root: string) {}

  async prepare(): Promise<void> {
    await this.directory();
  }

  async put(data: Buffer): Promise<string> {
    const digest = sha256(data);
    try {
      const directory = await this.directory();
      const path = join(directory, digest);
      try {
        await readVerified(path, digest);
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
        await publishObject(directory, path, digest, data);
      }
      // Другой процесс мог только что установить тот же объект.
      await syncDirectory(directory);
      return digest;
    } catch {
      throw unavailable();
    }
  }

  async read(digest: string): Promise<Buffer> {
    requireDigest(digest);
    try {
      const directory = await this.directory();
      return await readVerified(join(directory, digest), digest);
    } catch {
      throw unavailable();
    }
  }

  async putFile(path: string, { size, requestPrefix }: { size: number; requestPrefix: string }): Promise<{
    sha256: string; requestHash: string;
  }> {
    if (!Number.isSafeInteger(size) || size <= 0) throw unavailable();
    try {
      const directory = await this.directory();
      const source = await openRegular(path);
      try {
        if (source.size !== size) throw unavailable();
        const content = createHash('sha256');
        const request = createHash('sha256').update(requestPrefix);
        const temporary = join(directory, `.pending-${randomUUID()}`);
        const file = await open(temporary, 'wx', 0o600);
        try {
          try {
            for await (const block of fileBlocks(source.file, size)) {
              content.update(block);
              request.update(block);
              await file.writeFile(block);
            }
            await file.sync();
          } finally {
            await file.close();
          }
          const digest = content.digest('hex');
          await installObject(temporary, join(directory, digest), digest);
          await syncDirectory(directory);
          return { sha256: digest, requestHash: request.digest('hex') };
        } finally {
          await unlink(temporary);
        }
      } finally {
        await source.file.close();
      }
    } catch {
      throw unavailable();
    }
  }

  async open(digest: string): Promise<{ data: Readable; size: number }> {
    requireDigest(digest);
    try {
      const directory = await this.directory();
      const { file, size } = await openVerified(join(directory, digest), digest);
      try {
        if (size === 0) {
          await file.close();
          return { data: Readable.from([], { objectMode: false }), size };
        }
        // Начинаем выдачу с нулевой позиции того же проверенного дескриптора.
        return { data: file.createReadStream({ start: 0, end: size - 1 }), size };
      } catch (error) {
        await file.close();
        throw error;
      }
    } catch {
      throw unavailable();
    }
  }

  private async directory(): Promise<string> {
    try {
      const root = resolve(this.root);
      if (!isAbsolute(this.root) || dirname(root) === root || (windows && parse(this.root).root.length === 1)) {
        throw unavailable();
      }
      const actual = await resolvedPath(root);
      if (windows ? actual.toLowerCase() !== root.toLowerCase() : actual !== root) throw unavailable();
      const firstCreated = await mkdir(root, { recursive: true, mode: 0o700 });
      const info = await lstat(root);
      if (!info.isDirectory() || (!windows && (info.mode & 0o077) !== 0)) throw unavailable();
      await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
      if (firstCreated && !windows) await syncNewDirectories(root, firstCreated);
      return root;
    } catch {
      throw unavailable();
    }
  }
}

export async function loadCadBytes(objects: CadObjects | undefined, inline: Buffer | null, digest: string | null): Promise<Buffer> {
  if (digest !== null && objects) return objects.read(digest);
  if (digest === null && inline !== null) return inline;
  throw unavailable();
}

export async function openCadBytes(objects: CadObjects | undefined, inline: Buffer | null, digest: string | null): Promise<{
  data: Buffer | Readable; size: number;
}> {
  if (digest !== null && objects) return objects.open(digest);
  if (digest === null && inline !== null) return { data: inline, size: inline.length };
  throw unavailable();
}

function isVector(value: unknown): boolean {
  return Array.isArray(value) && value.length === 3 && value.every((coordinate: unknown) =>
    typeof coordinate === 'number' && Number.isFinite(coordinate));
}

function isScene(value: unknown): value is Scene {
  if (!value || typeof value !== 'object') return false;
  const scene = value as Partial<Scene>;
  return scene.units === 'mm' && typeof scene.name === 'string' && Array.isArray(scene.modules) &&
    Array.isArray(scene.materials) && Array.isArray(scene.panels) && isVector(scene.bounds?.min) && isVector(scene.bounds?.max);
}

export async function loadCadScene(objects: CadObjects | undefined, inline: Scene | null, digest: string | null): Promise<Scene> {
  if (digest === null && inline !== null) return inline;
  const bytes = await loadCadBytes(objects, null, digest);
  try {
    const scene: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (isScene(scene)) return scene;
  } catch {
    throw unavailable();
  }
  throw unavailable();
}
