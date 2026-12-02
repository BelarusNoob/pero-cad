import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, opendir, unlink, type FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { resolvedPath, type CadObjects } from './cad-objects.js';
import { cadImportFingerprintPrefix, type CadProject, type CadStore, type CadUploadedImportRequest } from './cad-store.js';
import { WebError } from './types.js';

export const CAD_UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
export const CAD_RESUMABLE_UPLOAD_LIMIT = 250 * 1024 * 1024;
const lifetimeMs = 24 * 60 * 60 * 1000;
const lifetime = "interval '24 hours'";
const live = '(completed_project_id IS NOT NULL OR expires_at>clock_timestamp())';
const cleanable = "(NOT spool_removed AND (completed_project_id IS NOT NULL OR expires_at<=clock_timestamp()))";
const windows = process.platform === 'win32';
const openFlags = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const partName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.part$/u;

type Chunk = { offset: number; size: number; sha256: string };
type UploadRow = {
  id: string;
  request_key: string;
  source_name: string;
  source_format: 'b3d' | 'skp';
  project_id: string | null;
  base_revision_id: string | null;
  received_bytes: number;
  size: number;
  chunks: Chunk[];
  completed_project_id: string | null;
  source_sha256: string | null;
  request_hash: string | null;
};
type UploadIdentity = Omit<CadUploadedImportRequest, 'sourceSha256' | 'requestHash'>;
type UploadRequest = UploadIdentity & { size: number };

export class CadUploadOffsetError extends WebError {
  constructor(readonly offset: number) {
    super(409, 'Смещение загрузки изменилось.');
  }
}

function notFound() {
  return new WebError(404, 'Загрузка не найдена или истекла.');
}

function unavailable() {
  return new WebError(503, 'Временное хранилище загрузок CAD недоступно.');
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function checksum(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function uploadView(row: UploadRow) {
  return {
    id: row.id, offset: row.received_bytes, size: row.size, chunkSize: CAD_UPLOAD_CHUNK_SIZE,
    chunks: row.chunks, completed: row.completed_project_id !== null,
  };
}

function metadata(row: UploadRow): UploadIdentity {
  return {
    requestKey: row.request_key, sourceName: row.source_name, sourceFormat: row.source_format,
    projectId: row.project_id ?? undefined, baseRevisionId: row.base_revision_id ?? undefined,
  };
}

function sameRequest(row: UploadRow, input: UploadRequest) {
  return row.size === input.size && row.source_name === input.sourceName && row.source_format === input.sourceFormat &&
    row.project_id === (input.projectId ?? null) && row.base_revision_id === (input.baseRevisionId ?? null);
}

async function syncDirectory(directory: string) {
  if (windows) return;
  const file = await open(directory, 'r');
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

function privateFile(info: Stats) {
  return info.isFile() && info.nlink === 1 && (windows || (info.mode & 0o077) === 0);
}

export class CadUploadStore {
  private readonly spool: string;

  constructor(private readonly pool: Pool, private readonly cad: CadStore, private readonly objects: CadObjects,
    private readonly objectRoot: string) {
    this.spool = resolve(objectRoot, '.uploads');
  }

  async prepare() {
    await this.objects.prepare();
    try {
      // Не создаём каталог через символическую ссылку, в том числе при первом запуске.
      const actual = await resolvedPath(this.spool);
      if (windows ? actual.toLowerCase() !== this.spool.toLowerCase() : actual !== this.spool) throw unavailable();
      const created = await mkdir(this.spool, { recursive: true, mode: 0o700 });
      await this.spoolDirectory();
      if (created) await syncDirectory(this.objectRoot);
    } catch {
      throw unavailable();
    }
  }

  async start(owner: string, input: UploadRequest) {
    return this.transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['cad-resumable-upload', owner, input.requestKey])]);
      const { rows } = await client.query<UploadRow & { live: boolean }>(`
        SELECT *, ${live} AS live FROM cad_resumable_uploads WHERE owner_key=$1 AND request_key=$2 FOR UPDATE
      `, [owner, input.requestKey]);
      const previous = rows[0];
      if (previous) {
        if (!sameRequest(previous, input)) throw new WebError(409, 'Ключ повтора уже использован для другой загрузки.');
        if (previous.completed_project_id !== null ||
          (previous.live && await this.hasConfirmedPrefix(previous))) {
          return uploadView(previous);
        }
      }

      await this.checkProject(client, owner, input);
      if (previous) {
        await this.removeSpool(previous.id);
        await client.query('DELETE FROM cad_resumable_uploads WHERE id=$1', [previous.id]);
      }
      const { rows: created } = await client.query<UploadRow>(`
        INSERT INTO cad_resumable_uploads (owner_key, request_key, source_name, source_format, size, project_id, base_revision_id, expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+${lifetime}) RETURNING *
      `, [owner, input.requestKey, input.sourceName, input.sourceFormat, input.size, input.projectId ?? null, input.baseRevisionId ?? null]);
      return uploadView(created[0]);
    });
  }

  async get(owner: string, id: string) {
    return this.transaction(async client => {
      // Общая блокировка не даёт удалить файл между проверкой статуса и чтением размера.
      const row = await this.lockUpload(client, owner, id, 'SHARE');
      if (row.completed_project_id === null && !await this.hasConfirmedPrefix(row)) {
        throw new WebError(410, 'Временный файл загрузки утрачен. Начните загрузку заново.');
      }
      return uploadView(row);
    });
  }

  async append(owner: string, id: string, offset: number, data: Buffer) {
    return this.transaction(async client => {
      const row = await this.lockUpload(client, owner, id);
      if (offset !== row.received_bytes || row.received_bytes === row.size) throw new CadUploadOffsetError(row.received_bytes);
      if (data.length !== Math.min(CAD_UPLOAD_CHUNK_SIZE, row.size - offset)) {
        throw new WebError(400, 'Размер части не соответствует размеру загрузки.');
      }

      const file = await this.openSpool(row, true);
      try {
        for (let written = 0; written < data.length;) {
          const result = await file.write(data, written, data.length - written, offset + written);
          if (!result.bytesWritten) throw unavailable();
          written += result.bytesWritten;
        }
        await file.sync();
      } catch {
        throw unavailable();
      } finally {
        await file.close();
      }

      const chunk = { offset, size: data.length, sha256: checksum(data) };
      const { rows } = await client.query<UploadRow>(`
        UPDATE cad_resumable_uploads
        SET received_bytes=$2, chunks=chunks || jsonb_build_array($3::jsonb), expires_at=clock_timestamp()+${lifetime}
        WHERE id=$1 RETURNING *
      `, [id, offset + data.length, JSON.stringify(chunk)]);
      return uploadView(rows[0]);
    });
  }

  async complete(owner: string, id: string): Promise<CadProject> {
    const project = await this.transaction(async client => {
      const row = await this.lockUpload(client, owner, id);
      const identity = metadata(row);
      if (row.source_sha256 && row.request_hash) {
        return this.cad.queueUploadedImport(client, owner, { ...identity, sourceSha256: row.source_sha256, requestHash: row.request_hash });
      }
      if (row.received_bytes !== row.size) throw new CadUploadOffsetError(row.received_bytes);

      await this.verifyChunks(row);
      const { sha256, requestHash } = await this.objects.putFile(this.spoolPath(id), {
        size: row.size, requestPrefix: cadImportFingerprintPrefix(identity),
      });
      const queued = await this.cad.queueUploadedImport(client, owner, { ...identity, sourceSha256: sha256, requestHash });
      await client.query(`
        UPDATE cad_resumable_uploads SET completed_project_id=$2, source_sha256=$3, request_hash=$4 WHERE id=$1
      `, [id, queued.id, sha256, requestHash]);
      return queued;
    });
    // После COMMIT потеря HTTP-ответа не прерывает импорт. Временный файл уберёт очистка.
    await this.cleanupUpload(id).catch(() => undefined);
    return project;
  }

  async cleanup(): Promise<void> {
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM cad_resumable_uploads WHERE ${cleanable} ORDER BY expires_at, id LIMIT 32
    `);
    for (const { id } of rows) await this.cleanupUpload(id).catch(() => undefined);
    await this.cleanupOrphans();
  }

  private async checkProject(client: PoolClient, owner: string, input: UploadRequest) {
    if (!input.projectId) return;
    const { rows } = await client.query<{ head: string | null }>(`
      SELECT (SELECT id FROM cad_revisions WHERE project_id=p.id ORDER BY number DESC LIMIT 1) AS head
      FROM cad_projects p WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='import'
    `, [owner, input.projectId]);
    if (!rows[0]) throw new WebError(404, 'Проект не найден.');
    if (rows[0].head !== (input.baseRevisionId ?? null)) {
      throw new WebError(409, 'Редакция проекта изменилась. Выберите актуальную и загрузите файл повторно.');
    }
  }

  private async lockUpload(client: PoolClient, owner: string, id: string, mode: 'SHARE' | 'UPDATE' = 'UPDATE') {
    const { rows } = await client.query<UploadRow>(`
      SELECT * FROM cad_resumable_uploads WHERE id=$1 AND owner_key=$2 AND ${live} FOR ${mode}
    `, [id, owner]);
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  private spoolPath(id: string) {
    const name = id + '.part';
    if (!partName.test(name)) throw unavailable();
    return join(this.spool, name);
  }

  private async spoolDirectory() {
    const actual = await resolvedPath(this.spool);
    const info = await lstat(this.spool);
    if ((windows ? actual.toLowerCase() !== this.spool.toLowerCase() : actual !== this.spool) ||
      !info.isDirectory() || (!windows && (info.mode & 0o077) !== 0)) throw unavailable();
  }

  private async hasConfirmedPrefix(row: UploadRow) {
    if (row.received_bytes === 0) return true;
    try {
      await this.spoolDirectory();
    } catch {
      throw unavailable();
    }
    try {
      const info = await lstat(this.spoolPath(row.id));
      if (!privateFile(info)) throw unavailable();
      return info.size >= row.received_bytes;
    } catch (error) {
      if (missing(error)) return false;
      throw unavailable();
    }
  }

  private async openSpool(row: UploadRow, allowCreate: boolean): Promise<FileHandle> {
    let file: FileHandle | undefined;
    try {
      await this.spoolDirectory();
      const path = this.spoolPath(row.id);
      const before = await lstat(path).catch(error => {
        if (missing(error) && allowCreate && row.received_bytes === 0) return undefined;
        throw error;
      });
      if (before && !privateFile(before)) throw unavailable();
      file = await open(path, before ? openFlags : openFlags | constants.O_CREAT | constants.O_EXCL, 0o600);
      const info = await file.stat();
      if (!privateFile(info) || (before && (info.ino !== before.ino || info.dev !== before.dev)) ||
        info.size < row.received_bytes) throw unavailable();
      if (info.size > row.received_bytes) {
        // Сбой мог оставить хвост после последнего зафиксированного смещения.
        await file.truncate(row.received_bytes);
        await file.sync();
      }
      if (!before) await syncDirectory(this.spool);
      return file;
    } catch {
      await file?.close().catch(() => undefined);
      throw unavailable();
    }
  }

  private async verifyChunks(row: UploadRow) {
    const file = await this.openSpool(row, false);
    const buffer = Buffer.allocUnsafe(Math.min(row.size, CAD_UPLOAD_CHUNK_SIZE));
    try {
      let offset = 0;
      for (const chunk of row.chunks) {
        if (chunk.offset !== offset || chunk.size !== Math.min(CAD_UPLOAD_CHUNK_SIZE, row.size - offset)) throw unavailable();
        for (let read = 0; read < chunk.size;) {
          const result = await file.read(buffer, read, chunk.size - read, offset + read);
          if (!result.bytesRead) throw unavailable();
          read += result.bytesRead;
        }
        if (checksum(buffer.subarray(0, chunk.size)) !== chunk.sha256) throw unavailable();
        offset += chunk.size;
      }
      if (offset !== row.size) throw unavailable();
    } catch {
      throw unavailable();
    } finally {
      await file.close();
    }
  }

  private async removeSpool(id: string) {
    await this.spoolDirectory();
    const path = this.spoolPath(id);
    try {
      await unlink(path);
      await syncDirectory(this.spool);
    } catch (error) {
      if (!missing(error)) throw unavailable();
    }
  }

  private async cleanupUpload(id: string) {
    await this.transaction(async client => {
      const row = await client.query(`
        SELECT 1 FROM cad_resumable_uploads WHERE id=$1 AND ${cleanable} FOR UPDATE SKIP LOCKED
      `, [id]);
      if (!row.rowCount) return;
      await this.removeSpool(id);
      await client.query('UPDATE cad_resumable_uploads SET spool_removed=true WHERE id=$1', [id]);
    });
  }

  private async cleanupOrphans() {
    await this.spoolDirectory();
    const directory = await opendir(this.spool);
    for await (const entry of directory) {
      if (!entry.isFile() || !partName.test(entry.name)) continue;
      const id = entry.name.slice(0, -5);
      try {
        const info = await lstat(this.spoolPath(id));
        if (!privateFile(info) || info.mtimeMs > Date.now() - lifetimeMs) continue;
        const row = await this.pool.query('SELECT 1 FROM cad_resumable_uploads WHERE id=$1', [id]);
        if (!row.rowCount) await this.removeSpool(id);
      } catch {
        // Проверим остальные файлы при следующем запуске очистки.
      }
    }
  }

  private async transaction<T>(action: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await action(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
