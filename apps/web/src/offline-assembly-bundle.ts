import { Unzip } from 'fflate';
import {
  isOfflineAssemblySvgPath, isOfflineFilePath, offlineBundleByteLimit, offlineBundleFormat, offlineChunkBytes,
  offlineCoreFiles, offlineEntryLimit, offlineManifestPath, type OfflineAssignment, type OfflineManifest, type OfflineMime,
} from '../../../packages/web-model/src/assembly-offline-contract';

const text = new TextDecoder('utf-8', { fatal: true });
const empty = new Uint8Array(0);
const manifestLimit = 16 * 1024 * 1024;
const issue = () => new Error('Комплект не прошёл проверку целостности.');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const digest = /^[a-f0-9]{64}$/u;

export const offlineNetworkWaitMs = 30_000;
export const offlineNetworkTimeout = () => new DOMException('Сервис долго не передаёт данные офлайн-комплекта.', 'TimeoutError');

type LocalEntry = { path: string; offset: number; bytes: number; crc: number; header: Uint8Array<ArrayBuffer> };
type ReceivedFile = { bytes: number; chunkSha256: string[] };
type WriteBlock = (path: string, index: number, blob: Blob) => Promise<void>;

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function isOfflineAssignment(value: unknown): value is OfflineAssignment {
  if (!exactKeys(value, ['id', 'projectId', 'projectName', 'revision', 'assignedAt'])) return false;
  const { id, projectId, projectName, revision, assignedAt } = value;
  return typeof id === 'string' && uuid.test(id) && typeof projectId === 'string' && uuid.test(projectId) &&
    typeof projectName === 'string' && projectName.trim().length > 0 && projectName.length <= 2048 &&
    exactKeys(revision, ['id', 'number']) && typeof revision.id === 'string' && uuid.test(revision.id) &&
    typeof revision.number === 'number' && Number.isSafeInteger(revision.number) && revision.number > 0 &&
    typeof assignedAt === 'string' && assignedAt.length <= 32 && Number.isFinite(Date.parse(assignedAt));
}

export function sameOfflineAssignment(first: OfflineAssignment, second: OfflineAssignment) {
  return first.id === second.id && first.projectId === second.projectId && first.revision.id === second.revision.id &&
    first.revision.number === second.revision.number && first.assignedAt === second.assignedAt;
}

export function createOfflineAssemblySvgDecoder(): DecompressionStream | undefined {
  if (typeof DecompressionStream !== 'function') return;
  try { return new DecompressionStream('gzip'); } catch { return; }
}

function expectedMime(path: string, mime: unknown): mime is OfflineMime {
  if (path === 'model.glb') return mime === 'model/gltf-binary';
  if (path.endsWith('.json')) return mime === 'application/json';
  if (path.endsWith('.svg')) return mime === 'image/svg+xml' || (mime === 'application/gzip' && isOfflineAssemblySvgPath(path));
  return mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp';
}

function verifiedManifest(bytes: Uint8Array, expected: OfflineAssignment, observed: ReadonlyMap<string, ReceivedFile>): OfflineManifest {
  const value: unknown = JSON.parse(text.decode(bytes));
  if (!exactKeys(value, ['format', 'assignment', 'files']) || value.format !== offlineBundleFormat ||
      !isOfflineAssignment(value.assignment) || !sameOfflineAssignment(value.assignment, expected) ||
      !Array.isArray(value.files) || value.files.length !== observed.size) throw issue();
  const files = new Set<string>();
  for (const file of value.files as unknown[]) {
    if (!exactKeys(file, ['path', 'mime', 'bytes', 'chunkSha256']) || typeof file.path !== 'string' ||
        !isOfflineFilePath(file.path) || !expectedMime(file.path, file.mime) || files.has(file.path)) throw issue();
    const received = observed.get(file.path);
    if (!received || file.bytes !== received.bytes || !Array.isArray(file.chunkSha256) ||
        file.chunkSha256.length !== received.chunkSha256.length || !file.chunkSha256.every((hash, index) =>
          typeof hash === 'string' && digest.test(hash) && hash === received.chunkSha256[index])) throw issue();
    files.add(file.path);
  }
  if (offlineCoreFiles.some(path => !files.has(path))) throw issue();
  return value as unknown as OfflineManifest;
}

class ArchiveReader {
  private chunk = empty as Uint8Array;
  private received = 0;
  position = 0;

  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>, private signal: AbortSignal,
    private length?: number, private progress?: (received: number) => void) {}

  private async nextChunk(): Promise<Uint8Array | undefined> {
    let expired: DOMException | undefined;
    const timer = setTimeout(() => {
      expired = offlineNetworkTimeout();
      void this.reader.cancel(expired).catch(() => undefined);
    }, offlineNetworkWaitMs);
    try {
      while (true) {
        const read = await this.reader.read();
        this.signal.throwIfAborted();
        if (expired) throw expired;
        if (read.done) return;
        if (read.value.length) return read.value;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async part(limit: number): Promise<Uint8Array | undefined> {
    this.signal.throwIfAborted();
    if (!this.chunk.length) {
      const next = await this.nextChunk();
      if (!next) {
        if (this.length !== undefined && this.received !== this.length) throw issue();
        return;
      }
      this.chunk = next;
      this.received += this.chunk.length;
      if (this.received > offlineBundleByteLimit || (this.length !== undefined && this.received > this.length)) throw issue();
      this.progress?.(this.received);
    }
    const bytes = this.chunk.subarray(0, limit);
    this.chunk = this.chunk.subarray(bytes.length);
    this.position += bytes.length;
    return bytes;
  }

  async exact(length: number) {
    const bytes = new Uint8Array(length);
    for (let at = 0; at < length;) {
      const read = await this.part(length - at);
      if (!read) throw issue();
      bytes.set(read, at);
      at += read.length;
    }
    return bytes;
  }
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

async function localEntry(reader: ArchiveReader): Promise<LocalEntry> {
  const offset = reader.position;
  const fixed = await reader.exact(30);
  const data = view(fixed);
  const bytes = data.getUint32(18, true);
  const nameLength = data.getUint16(26, true);
  if (data.getUint32(0, true) !== 0x04034b50 || data.getUint16(6, true) !== 0 || data.getUint16(8, true) !== 0 ||
      !bytes || bytes > offlineBundleByteLimit || data.getUint32(22, true) !== bytes ||
      !nameLength || nameLength > 128 || data.getUint16(28, true) !== 0) throw issue();
  const name = await reader.exact(nameLength);
  const path = text.decode(name);
  if (path !== offlineManifestPath && !isOfflineFilePath(path)) throw issue();
  if (path.length !== name.length || (path === offlineManifestPath && bytes > manifestLimit)) throw issue();
  const header = new Uint8Array(fixed.length + name.length);
  header.set(fixed);
  header.set(name, fixed.length);
  return { path, offset, bytes, header, crc: data.getUint32(14, true) };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

async function unpackEntry(reader: ArchiveReader, entry: LocalEntry, receive: (bytes: Uint8Array) => void | Promise<void>) {
  let emitted: Uint8Array | undefined;
  let ended = false;
  let crc = 0xffffffff;
  const unzip = new Unzip(file => {
    if (file.name !== entry.path || file.compression !== 0 || file.size !== entry.bytes || file.originalSize !== entry.bytes) throw issue();
    file.ondata = (error, bytes, final) => {
      if (error || emitted) throw issue();
      emitted = bytes;
      ended = final;
    };
    file.start();
  });
  unzip.push(entry.header);
  for (let offset = 0; offset < entry.bytes;) {
    const part = await reader.part(entry.bytes - offset);
    if (!part) throw issue();
    unzip.push(part);
    const bytes: Uint8Array | undefined = emitted;
    emitted = undefined;
    if (!bytes || bytes.length !== part.length) throw issue();
    for (let index = 0; index < bytes.length; index++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[index]) & 255];
    await receive(bytes);
    offset += part.length;
  }
  unzip.push(empty, true);
  if (!ended || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) throw issue();
}

async function storedFile(reader: ArchiveReader, entry: LocalEntry, write: WriteBlock): Promise<ReceivedFile> {
  const block = new Uint8Array(Math.min(entry.bytes, offlineChunkBytes));
  const chunkSha256: string[] = [];
  let used = 0;
  let total = 0;
  await unpackEntry(reader, entry, async bytes => {
    for (let offset = 0; offset < bytes.length;) {
      const next = bytes.subarray(offset, offset + block.length - used);
      block.set(next, used);
      used += next.length;
      total += next.length;
      offset += next.length;
      if (used === block.length || total === entry.bytes) {
        const raw = block.subarray(0, used);
        const sha = new Uint8Array(await crypto.subtle.digest('SHA-256', raw));
        await write(entry.path, chunkSha256.length, new Blob([raw]));
        chunkSha256.push(Array.from(sha, byte => byte.toString(16).padStart(2, '0')).join(''));
        used = 0;
      }
    }
  });
  return { bytes: total, chunkSha256 };
}

async function verifyDirectory(reader: ArchiveReader, entries: LocalEntry[]) {
  const start = reader.position;
  for (const entry of entries) {
    const data = view(await reader.exact(46));
    if (data.getUint32(0, true) !== 0x02014b50 || data.getUint16(8, true) !== 0 || data.getUint16(10, true) !== 0 ||
        data.getUint32(16, true) !== entry.crc || data.getUint32(20, true) !== entry.bytes || data.getUint32(24, true) !== entry.bytes ||
        data.getUint16(28, true) !== entry.path.length || data.getUint16(30, true) !== 0 || data.getUint16(32, true) !== 0 ||
        data.getUint16(34, true) !== 0 || data.getUint32(42, true) !== entry.offset ||
        text.decode(await reader.exact(entry.path.length)) !== entry.path) throw issue();
  }
  const size = reader.position - start;
  const end = view(await reader.exact(22));
  if (end.getUint32(0, true) !== 0x06054b50 || end.getUint16(4, true) !== 0 || end.getUint16(6, true) !== 0 ||
      end.getUint16(8, true) !== entries.length || end.getUint16(10, true) !== entries.length ||
      end.getUint32(12, true) !== size || end.getUint32(16, true) !== start || end.getUint16(20, true) !== 0 || await reader.part(1)) throw issue();
}

export function offlineContentLength(response: Response) {
  // Fetch декодирует тело, сохраняя Content-Length в байтах сжатого HTTP-ответа.
  const encodings = response.headers.get('Content-Encoding')?.split(',');
  if (encodings?.some(encoding => {
    const name = encoding.trim().toLowerCase();
    return name !== '' && name !== 'identity';
  })) return;
  const declared = response.headers.get('Content-Length');
  if (declared === null) return;
  const length = Number(declared);
  if (!/^\d+$/u.test(declared) || !Number.isSafeInteger(length) || length <= 0 || length > offlineBundleByteLimit) throw issue();
  return length;
}

export async function readVerifiedOfflineBundle(response: Response, assignment: OfflineAssignment, signal: AbortSignal,
  write: WriteBlock, progress?: (received: number) => void): Promise<OfflineManifest> {
  signal.throwIfAborted();
  if (!response.ok || !response.body || response.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/zip' ||
      response.headers.get('X-Pero-Revision-Id') !== assignment.revision.id) throw issue();
  const length = offlineContentLength(response);
  const stream = response.body.getReader();
  const abort = () => { void stream.cancel(signal.reason).catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  const reader = new ArchiveReader(stream, signal, length, progress);
  const entries: LocalEntry[] = [];
  const files = new Map<string, ReceivedFile>();
  try {
    for (let index = 0; index < offlineEntryLimit; index++) {
      const entry = await localEntry(reader);
      entries.push(entry);
      if (entry.path === offlineManifestPath) {
        const payload = new Uint8Array(entry.bytes);
        let at = 0;
        await unpackEntry(reader, entry, bytes => { payload.set(bytes, at); at += bytes.length; });
        const manifest = verifiedManifest(payload, assignment, files);
        await verifyDirectory(reader, entries);
        return manifest;
      }
      if (files.has(entry.path)) throw issue();
      files.set(entry.path, await storedFile(reader, entry, write));
    }
    throw issue();
  } catch (error) {
    abort();
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    stream.releaseLock();
  }
}
