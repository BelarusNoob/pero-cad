import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { WebError, type Scene } from './types.js';

const windows = process.platform === 'win32';
const digestPattern = /^[0-9a-f]{64}$/u;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function unavailable() {
  return new WebError(503, 'Хранилище CAD временно недоступно.');
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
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

async function readVerified(path: string, digest: string): Promise<Buffer> {
  const before = await lstat(path);
  if (!before.isFile()) throw unavailable();
  const file = await open(path, readFlags);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) throw unavailable();
    const data = await file.readFile();
    if (sha256(data) !== digest) throw unavailable();
    return data;
  } finally {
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
    try {
      await link(temporary, path);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      await readVerified(path, digest);
    }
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
    if (typeof digest !== 'string' || digest.length !== 64 || !digestPattern.test(digest)) throw unavailable();
    try {
      const directory = await this.directory();
      return await readVerified(join(directory, digest), digest);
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
