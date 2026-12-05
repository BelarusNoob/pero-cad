import { createHash, randomUUID } from 'node:crypto';
import { canonicalHash } from '@bazis/contracts';
import type { Pool, PoolClient } from 'pg';
import { assignedRevisionScope, assignmentNotFound } from './cad-assembly-store.js';
import type { CadImportConvert, CadNativeCameraReader } from './cad-import-process.js';
import { loadCadBytes, loadCadScene, openCadBytes, type CadObjects } from './cad-objects.js';
import type { Readable } from 'node:stream';
import { activeEmbedPublicationJoin } from './cad-review-store.js';
import { WebError } from './types.js';
import type { Scene } from './types.js';
import { compatibleNativeMotionAdditions } from '../../../../packages/web-model/src/b3d-native-motion-refresh.js';
import { maxImportedMotions } from '../../../../packages/web-model/src/imported-motion.js';
import { isReviewDecorMaterial } from '../../../../packages/web-model/src/review-decor-material.js';

export const CAD_UPLOAD_LIMIT = 32 * 1024 * 1024;
export const CAD_RESUMABLE_LIMIT = 250 * 1024 * 1024;
const MAX_IMPORT_ATTEMPTS = 3;
const IMPORT_LEASE_SECONDS = 180;
const STORAGE_RETRY_SECONDS = 15;
const MAX_APPEARANCE_IMAGE_BYTES = 8 * 1024 * 1024;
const appearancePartId = /^[A-Za-z0-9._~:/-]{1,200}$/u;
const appearanceDecorId = /^facade-[a-z0-9-]{1,56}$/u;
const appearanceImageHash = /^[0-9a-f]{64}$/u;
const expiredImport = 'Импорт прервался несколько раз. Загрузите файл повторно.';
const staleRevision = 'Редакция проекта изменилась. Выберите актуальную и загрузите файл повторно.';
const changedNativeSource = 'Исходный файл модели изменился. Откройте актуальную редакцию.';
const nativeReadOperations = {
  motions: {
    prefix: 'server/native-motions-v1/',
    subject: 'открывания',
    stale: 'Редакция проекта изменилась. Выберите актуальную перед чтением движений.',
    unsupported: 'Чтение движений доступно только для моделей B3D.',
  },
  camera: {
    prefix: 'server/native-camera-v1/',
    subject: 'ракурса',
    stale: 'Редакция проекта изменилась. Выберите актуальную перед чтением ракурса.',
    unsupported: 'Чтение ракурса доступно только для моделей B3D.',
  },
} as const;

export type CadSourceFormat = 'b3d' | 'skp';
export type CadImportStatus = 'queued' | 'running' | 'ready' | 'failed';

export interface CadProjectSummary {
  id: string;
  kind: 'import';
  name: string;
  updatedAt: string;
  status: CadImportStatus;
}

export interface CadLibraryProject extends CadProjectSummary {
  folderId: string | null;
  orderNumber: string | null;
  priceByn: string | null;
}

type CadLibraryFilter = { projectId?: string; q?: string; folderId?: string | null };

export interface CadRevision {
  id: string;
  number: number;
  createdAt: string;
  sourceName: string;
  sourceFormat: CadSourceFormat;
  nativeMotionsRead?: true;
  nativeCameraRead?: true;
}

export interface CadProject extends CadProjectSummary {
  error: string | null;
  revisions: CadRevision[];
}

export interface CadImportRequest {
  projectId?: string;
  baseRevisionId?: string;
  requestKey: string;
  sourceName: string;
  sourceFormat: CadSourceFormat;
  source: Buffer;
}

type CadImportMetadata = Omit<CadImportRequest, 'source'>;
type CadImportIdentity = Omit<CadImportMetadata, 'requestKey'>;

export interface CadUploadedImportRequest extends CadImportMetadata {
  sourceSha256: string;
  requestHash: string;
}

export interface CadImportJob {
  id: string;
  leaseToken: string;
  sourceName: string;
  sourceFormat: CadSourceFormat;
  source: Buffer;
}

export type CadStreamImportJob = Omit<CadImportJob, 'source'> & { source: Buffer | Readable };

export type CadImportOutcome = {
  scene: Scene; glb: Buffer; nativeMotionsRead?: true; nativeCameraRead?: true;
} | { error: string };
type NativeReadOperation = keyof typeof nativeReadOperations;
type NativeReadScope = { operation: 'motions' } | { operation: 'camera'; sessionHash: string };
type NativeReadJob = NativeReadScope & { id: string };
type ScheduleNativeRead<T> = (read: () => Promise<T | null | undefined>) => Promise<T | null | undefined>;
type CameraReference = NonNullable<Scene['referenceView']>;
type NativeSourceStatus = {
  import_job_id: string; source_format: CadSourceFormat; source_sha256: string | null;
  source_name: string; source_object_sha256: string | null; inline_source: Buffer | null;
  is_current: boolean; same_import: boolean; import_pending: boolean; marker_hash: string | null;
};
export type CadAssetKind = 'scene' | 'glb' | 'source';
export interface CadRevisionAsset {
  data: Scene | Buffer;
  sourceName: string;
  sourceFormat: CadSourceFormat;
}

export interface CadOwnerAppearanceChange {
  partId: string;
  decorId: string | null;
}

export interface CadOwnerAppearance {
  partId: string;
  decorId: string;
  imageSha256: string;
  scaleMm: number;
  scaleMmY: number;
  rotationDeg: number;
}

export interface CadOwnerAppearanceImage {
  bytes: Buffer;
  mimeType: 'image/jpeg' | 'image/png';
}

export interface CadImportedTexture {
  materialId: string;
  imageSha256: string;
  scaleMm: number;
  scaleMmY: number;
  rotationDeg: number;
}

export interface CadPreparedOwnerAppearance {
  partId: string;
  appearance: Omit<CadOwnerAppearance, 'partId'> | null;
  asset?: CadOwnerAppearanceImage;
}

export type PrepareCadOwnerAppearance = (scene: Scene, edits: readonly CadOwnerAppearanceChange[]) =>
  readonly CadPreparedOwnerAppearance[] | Promise<readonly CadPreparedOwnerAppearance[]>;

type ProjectRow = {
  id: string;
  name: string;
  updated_at: Date;
  status: CadImportStatus;
};
type ProjectDetailRow = ProjectRow & { error: string | null; revisions: CadRevision[] };
type Queryable = Pick<Pool, 'query'>;
type ImportedRevisionWriteOptions = { modelSha256?: string; nativeRead?: NativeReadJob };
type AppearanceScope = { owner: string; projectId: string } | { reviewId: string; embedId?: string } |
  { sessionHash: string; assignmentId: string };

const summaryColumns = `
  p.id, p.name, GREATEST(p.updated_at, COALESCE(latest.completed_at, latest.created_at)) AS updated_at,
  latest.status
`;
const latestJob = `
  FROM cad_projects p
  JOIN LATERAL (
    SELECT status, error, created_at, completed_at FROM cad_import_jobs
    WHERE project_id=p.id ORDER BY position DESC LIMIT 1
  ) latest ON true
`;

function summary(row: ProjectRow): CadProjectSummary {
  return { id: row.id, kind: 'import', name: row.name, updatedAt: row.updated_at.toISOString(), status: row.status };
}

export function cadImportFingerprintPrefix(input: CadImportIdentity): string {
  return JSON.stringify([input.projectId ?? null, input.baseRevisionId ?? null, input.sourceName, input.sourceFormat]);
}

function nativeReadIdentity(operation: NativeReadOperation, projectId: string, jobId: string, sourceSha256: string) {
  const requestKey = nativeReadOperations[operation].prefix + jobId;
  return { requestKey, requestHash: canonicalHash({ requestKey, projectId, sourceSha256 }) };
}

function completedNativeRead(source: NativeSourceStatus, requestHash: string): boolean {
  if (!source.marker_hash || !source.same_import) return false;
  if (source.marker_hash !== requestHash) throw new WebError(409, changedNativeSource);
  return true;
}

function requireCurrentNativeSource(source: NativeSourceStatus, operation: NativeReadOperation) {
  if (!source.is_current) throw new WebError(409, nativeReadOperations[operation].stale);
  if (source.import_pending) throw new WebError(409, 'Модель уже обрабатывается.');
}

function safeError(value: string) {
  return value.replaceAll('\u0000', '').trim().slice(0, 1000) || 'Не удалось подготовить 3D-модель.';
}

function scopedAppearanceRevision(scope: AppearanceScope, revisionId: string) {
  if ('assignmentId' in scope) return assignedRevisionScope(scope.sessionHash, scope.assignmentId, revisionId);
  if ('owner' in scope) return {
    join: "JOIN cad_projects p ON p.id=r.project_id AND p.kind='import'",
    where: 'p.owner_key=$1 AND p.id=$2 AND r.id=$3',
    values: [scope.owner, scope.projectId, revisionId],
  };
  const join = 'JOIN cad_reviews publication ON publication.project_id=r.project_id AND publication.revision_id=r.id';
  const where = 'publication.id=$1 AND r.id=$2 AND publication.revoked_at IS NULL';
  if (scope.embedId !== undefined) return {
    join: `${join} ${activeEmbedPublicationJoin}`,
    where: `${where} AND embed.id=$3`,
    values: [scope.reviewId, revisionId, scope.embedId],
  };
  return { join, where, values: [scope.reviewId, revisionId] };
}

function appearanceNotFound(scope: AppearanceScope): WebError {
  if ('assignmentId' in scope) return assignmentNotFound();
  return new WebError(404, 'owner' in scope ? 'Редакция или текстура не найдена.' : 'Ссылка или текстура обзора недоступна.');
}

function invalidPreparedAppearance(): WebError {
  return new WebError(422, 'Не удалось сохранить выбранную текстуру декора.');
}

export class CadStore {
  private readonly nativeSourceReads = new Map<string, Promise<CadProject>>();

  constructor(private readonly pool: Pool, private readonly objects?: CadObjects) {}

  async list(owner: string): Promise<CadProjectSummary[]> {
    const { rows } = await this.pool.query<ProjectRow>(`
      SELECT ${summaryColumns}
      ${latestJob}
      WHERE p.owner_key=$1 AND p.kind='import'
      ORDER BY updated_at DESC, p.id
    `, [owner]);
    return rows.map(summary);
  }

  async listLibrary(owner: string, filter: CadLibraryFilter, db: Queryable = this.pool): Promise<CadLibraryProject[]> {
    const { rows } = await db.query<ProjectRow & {
      folder_id: string | null; order_number: string | null; price_byn: string | null;
    }>(`
      SELECT ${summaryColumns}, p.folder_id, p.order_number, p.price_byn::text AS price_byn
      ${latestJob}
      WHERE p.owner_key=$1 AND p.kind='import'
        AND ($2::uuid IS NULL OR p.id=$2)
        AND (NOT $3::boolean OR p.folder_id IS NOT DISTINCT FROM $4::uuid)
        AND ($5::text IS NULL OR strpos(lower(p.name),lower($5))>0 OR strpos(lower(p.order_number),lower($5))>0)
      ORDER BY updated_at DESC, p.id
    `, [owner, filter.projectId ?? null, filter.folderId !== undefined, filter.folderId ?? null, filter.q ?? null]);
    return rows.map(row => ({ ...summary(row), folderId: row.folder_id, orderNumber: row.order_number, priceByn: row.price_byn }));
  }

  async project(owner: string, projectId: string): Promise<CadProject> {
    return this.readProject(this.pool, owner, projectId);
  }

  async getOwnerAppearance(owner: string, projectId: string, revisionId: string): Promise<CadOwnerAppearance[]> {
    return this.readOwnerAppearance(this.pool, { owner, projectId }, revisionId);
  }

  async getOwnerAppearanceImage(owner: string, projectId: string, revisionId: string,
    imageSha256: string): Promise<CadOwnerAppearanceImage> {
    return this.readOwnerAppearanceImage({ owner, projectId }, revisionId, imageSha256);
  }

  async getReviewedOwnerAppearance(reviewId: string, revisionId: string, embedId?: string): Promise<CadOwnerAppearance[]> {
    return this.readOwnerAppearance(this.pool, { reviewId, embedId }, revisionId);
  }

  async getReviewedOwnerAppearanceImage(reviewId: string, revisionId: string, imageSha256: string,
    embedId?: string): Promise<CadOwnerAppearanceImage> {
    return this.readOwnerAppearanceImage({ reviewId, embedId }, revisionId, imageSha256);
  }

  async getAssignedOwnerAppearance(sessionHash: string, assignmentId: string, revisionId: string): Promise<CadOwnerAppearance[]> {
    return this.readOwnerAppearance(this.pool, { sessionHash, assignmentId }, revisionId);
  }

  async getAssignedOwnerAppearanceImage(sessionHash: string, assignmentId: string, revisionId: string,
    imageSha256: string): Promise<CadOwnerAppearanceImage> {
    return this.readOwnerAppearanceImage({ sessionHash, assignmentId }, revisionId, imageSha256);
  }

  async setImportedAppearance(owner: string, projectId: string, baseRevisionId: string, requestKey: string,
    changes: readonly CadOwnerAppearanceChange[], prepare: PrepareCadOwnerAppearance): Promise<CadProject> {
    const requested = new Map(changes.map(({ partId, decorId }) => [partId, decorId]));
    if (!changes.length || requested.size !== changes.length || changes.some(({ partId, decorId }) =>
      !appearancePartId.test(partId) || (decorId !== null && !appearanceDecorId.test(decorId)))) {
      throw new WebError(422, 'Проверьте выбранные детали и декоры.');
    }
    const requestHash = createHash('sha256')
      .update(JSON.stringify([projectId, baseRevisionId, [...requested]]))
      .digest('hex');
    return this.writeImportedRevision(owner, projectId, baseRevisionId, requestKey, requestHash, 'декора', async (client, source) => {
      await this.saveOwnerAppearance(client, owner, projectId, baseRevisionId, requested, await prepare(source, changes));
    });
  }

  async setImportedTextureFolder(owner: string, projectId: string, baseRevisionId: string, requestKey: string,
    bindings: readonly CadImportedTexture[], images: ReadonlyMap<string, CadOwnerAppearanceImage>, modelSha256?: string): Promise<CadProject> {
    const byMaterial = new Map(bindings.map(binding => [binding.materialId, binding]));
    if (!bindings.length || byMaterial.size !== bindings.length) {
      throw new WebError(422, 'Выберите разные исходные материалы для назначения текстур.');
    }
    const ordered = [...bindings].sort((a, b) => a.materialId < b.materialId ? -1 : a.materialId > b.materialId ? 1 : 0);
    const requestHash = canonicalHash({ operation: 'texture-folder', projectId, baseRevisionId,
      bindings: ordered, modelSha256: modelSha256 ?? null });
    return this.writeImportedRevision(owner, projectId, baseRevisionId, requestKey, requestHash, 'декора', async (client, source) => {
      const materials = new Map(source.materials.map(material => [material.id, material]));
      if (materials.size !== source.materials.length || bindings.some(binding =>
        !isReviewDecorMaterial(materials.get(binding.materialId)))) {
        throw new WebError(422, 'Текстуры можно назначать исходным материалам панелей и фасадов.');
      }

      const requested = new Map<string, string>();
      const prepared: CadPreparedOwnerAppearance[] = [];
      const unbound = new Set(byMaterial.keys());
      const parts = [...source.panels, ...(source.previewParts ?? []).filter(part => part.appearanceEditable)];
      for (const part of parts) {
        const binding = byMaterial.get(part.materialId);
        if (!binding) continue;
        const { imageSha256, scaleMm, scaleMmY, rotationDeg } = binding;
        const asset = images.get(imageSha256);
        if (!asset || !appearancePartId.test(part.id) || requested.has(part.id)) throw invalidPreparedAppearance();
        const decorId = 'facade-local-' + imageSha256.slice(0, 40);
        requested.set(part.id, decorId);
        unbound.delete(part.materialId);
        prepared.push({ partId: part.id, appearance: { decorId, imageSha256, scaleMm, scaleMmY, rotationDeg }, asset });
      }
      if (unbound.size) throw new WebError(422, 'Для выбранного исходного материала нет доступных поверхностей.');
      await this.saveOwnerAppearance(client, owner, projectId, baseRevisionId, requested, prepared);
    }, { modelSha256 });
  }

  async setImportedMotion(owner: string, projectId: string, baseRevisionId: string, requestKey: string,
    change: object, prepare: (scene: Scene) => Scene): Promise<CadProject> {
    const requestHash = canonicalHash({ operation: 'motion', projectId, baseRevisionId, change });
    return this.writeImportedRevision(owner, projectId, baseRevisionId, requestKey, requestHash, 'открывания', async (client, source) => {
      await this.appendDerivedRevision(client, projectId, baseRevisionId, { scene: prepare(source) });
    });
  }

  readNativeMotions(owner: string, projectId: string, baseRevisionId: string,
    convert: CadImportConvert, schedule?: ScheduleNativeRead<Scene>): Promise<CadProject> {
    return this.readNativeSource(owner, projectId, baseRevisionId, { operation: 'motions' }, async job => {
      const result = await convert(job);
      if ('error' in result) throw new WebError(422, safeError(result.error));
      return result.scene;
    }, async (client, scene, decoded, importJobId) => {
      const available = maxImportedMotions - (scene.motions?.length ?? 0);
      if (available <= 0) return;
      const candidates = compatibleNativeMotionAdditions(scene, decoded);
      if (!candidates.length) return;
      const reset = await this.nativeMotionResets(client, owner, projectId, importJobId,
        candidates.map(candidate => candidate.targetId));
      const added = candidates.filter(candidate => !reset.has(candidate.targetId)).slice(0, available).map(candidate => candidate.motion);
      if (added.length) await this.appendDerivedRevision(client, projectId, baseRevisionId,
        { scene: { ...scene, motions: [...(scene.motions ?? []), ...added] } });
    }, schedule);
  }

  readNativeCamera(owner: string, projectId: string, baseRevisionId: string, sessionHash: string,
    reader: CadNativeCameraReader, schedule?: ScheduleNativeRead<CameraReference>): Promise<CadProject> {
    return this.readNativeSource<CameraReference>(owner, projectId, baseRevisionId, { operation: 'camera', sessionHash }, async job => {
      const result = await reader(job.source);
      if ('error' in result) throw new WebError(422, safeError(result.error));
      return result.referenceView;
    }, async (client, scene, referenceView) => {
      if (scene.referenceView) return;
      await this.appendDerivedRevision(client, projectId, baseRevisionId, { scene: { ...scene, referenceView } });
    }, schedule);
  }

  private readNativeSource<T>(owner: string, projectId: string, baseRevisionId: string, scope: NativeReadScope,
    decode: (job: CadStreamImportJob) => Promise<T | null>,
    apply: (client: PoolClient, scene: Scene, decoded: T, importJobId: string) => Promise<void>,
    schedule?: ScheduleNativeRead<T>): Promise<CadProject> {
    const key = JSON.stringify([scope, owner, projectId, baseRevisionId]);
    const running = this.nativeSourceReads.get(key);
    if (running) return running;
    const pending = this.refreshNativeSource(owner, projectId, baseRevisionId, scope, decode, apply, schedule)
      .finally(() => { this.nativeSourceReads.delete(key); });
    this.nativeSourceReads.set(key, pending);
    return pending;
  }

  private async nativeSourceStatus(db: Queryable, owner: string, projectId: string, baseRevisionId: string,
    operation: NativeReadOperation, includeSource = false): Promise<NativeSourceStatus> {
    const { rows } = await db.query<NativeSourceStatus>(`
      SELECT j.id AS import_job_id, j.source_name, j.source_format, j.source_object_sha256,
        CASE WHEN $5::boolean AND j.source_format='b3d' AND head.id=r.id AND marker.request_key IS NULL
          THEN j.source END AS inline_source,
        CASE WHEN j.source_format='b3d' THEN COALESCE(j.source_object_sha256, encode(sha256(j.source),'hex')) END AS source_sha256,
        head.id=r.id AS is_current, head.import_job_id=j.id AS same_import,
        marker.request_hash AS marker_hash,
        EXISTS (SELECT 1 FROM cad_import_jobs active WHERE active.project_id=p.id AND active.status IN ('queued','running')) AS import_pending
      FROM cad_projects p
      JOIN cad_revisions r ON r.project_id=p.id AND r.id=$3 AND r.kind='import'
      JOIN cad_import_jobs j ON j.project_id=p.id AND j.id=r.import_job_id AND j.status='ready'
      JOIN LATERAL (
        SELECT id, import_job_id FROM cad_revisions WHERE project_id=p.id ORDER BY number DESC LIMIT 1
      ) head ON true
      LEFT JOIN cad_owner_appearance_requests marker ON marker.owner_key=p.owner_key
        AND marker.project_id=p.id AND marker.request_key=$4 || j.id::text
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='import'
    `, [owner, projectId, baseRevisionId, nativeReadOperations[operation].prefix, includeSource]);
    if (!rows[0]) throw new WebError(404, 'Редакция не найдена.');
    return rows[0];
  }

  private async refreshNativeSource<T>(owner: string, projectId: string, baseRevisionId: string,
    scope: NativeReadScope, decode: (job: CadStreamImportJob) => Promise<T | null>,
    apply: (client: PoolClient, scene: Scene, decoded: T, importJobId: string) => Promise<void>, schedule?: ScheduleNativeRead<T>) {
    const { operation } = scope;
    const source = await this.nativeSourceStatus(this.pool, owner, projectId, baseRevisionId, operation);
    const policy = nativeReadOperations[operation];
    if (source.source_format !== 'b3d') throw new WebError(415, policy.unsupported);
    const { import_job_id: jobId, source_sha256: sourceSha256 } = source;
    if (!sourceSha256) throw new WebError(404, 'Файл редакции не найден.');
    const { requestKey, requestHash } = nativeReadIdentity(operation, projectId, jobId, sourceSha256);
    if (completedNativeRead(source, requestHash)) return this.project(owner, projectId);
    requireCurrentNativeSource(source, operation);

    const read = async () => {
      // При уже заданном ракурсе достаточно записать отметку. B3D открывать не нужно.
      const hasSavedCamera = operation === 'camera' && await this.hasSavedCamera(owner, projectId, baseRevisionId);
      // Импорт или другая правка могли завершиться, пока запрос ждал допуска.
      const current = await this.nativeSourceStatus(this.pool, owner, projectId, baseRevisionId, operation, !hasSavedCamera);
      if (current.import_job_id !== jobId || current.source_format !== 'b3d' || current.source_sha256 !== sourceSha256)
        throw new WebError(409, changedNativeSource);
      if (completedNativeRead(current, requestHash)) return undefined;
      requireCurrentNativeSource(current, operation);
      return hasSavedCamera ? null : this.decodeNativeSource(current, decode);
    };
    const decoded = await (schedule ? schedule(read) : read());
    if (decoded === undefined) return this.project(owner, projectId);
    return this.writeImportedRevision(owner, projectId, baseRevisionId, requestKey, requestHash, policy.subject,
      decoded === null ? undefined : (client, scene) => apply(client, scene, decoded, jobId),
      { modelSha256: sourceSha256, nativeRead: { ...scope, id: jobId } });
  }

  private async hasSavedCamera(owner: string, projectId: string, revisionId: string) {
    const row = await this.revisionAssetRow(owner, projectId, revisionId, 'scene');
    const scene = await loadCadScene(this.objects, row.inline as Scene | null, row.object_sha256);
    return Boolean(scene.referenceView);
  }

  private async decodeNativeSource<T>(row: NativeSourceStatus,
    decode: (job: CadStreamImportJob) => Promise<T | null>): Promise<T | null> {
    const source = await openCadBytes(this.objects, row.inline_source, row.source_object_sha256);
    try {
      if (!source.size || source.size > CAD_RESUMABLE_LIMIT)
        throw new WebError(422, 'Размер сохранённого B3D выходит за допустимые пределы.');
      return await decode({ id: row.import_job_id, leaseToken: randomUUID(), sourceName: row.source_name,
        sourceFormat: 'b3d', source: source.data });
    } finally {
      if (!Buffer.isBuffer(source.data)) source.data.destroy();
    }
  }

  private async nativeMotionResets(client: PoolClient, owner: string, projectId: string, importJobId: string, targets: readonly string[]) {
    const { rows: [history] } = await client.query<{ revisions: string[]; hashes: string[] }>(`
      SELECT ARRAY(SELECT id FROM cad_revisions WHERE project_id=$2 AND import_job_id=$3) AS revisions,
        ARRAY(SELECT request_hash FROM cad_owner_appearance_requests WHERE owner_key=$1 AND project_id=$2) AS hashes
    `, [owner, projectId, importJobId]);
    const hashes = new Set(history.hashes);
    return new Set(targets.filter(targetId => history.revisions.some(baseRevisionId => hashes.has(canonicalHash({
      operation: 'motion', projectId, baseRevisionId, change: { targetId, motion: null },
    })))));
  }

  private async writeImportedRevision(owner: string, projectId: string, baseRevisionId: string, requestKey: string,
    requestHash: string, subject: 'декора' | 'открывания' | 'ракурса',
    apply: ((client: PoolClient, scene: Scene) => Promise<void>) | undefined,
    { modelSha256, nativeRead }: ImportedRevisionWriteOptions = {}): Promise<CadProject> {
    const validKey = nativeRead === undefined ? /^[a-z0-9._:-]{1,128}$/iu.test(requestKey)
      : requestKey === nativeReadOperations[nativeRead.operation].prefix + nativeRead.id;
    if (!validKey)
      throw new WebError(400, 'Для сохранения требуется заголовок Idempotency-Key.');
    return this.transaction(async client => {
      // Прежний журнал остаётся общим для точных повторов обеих правок.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['cad-owner-appearance', owner, requestKey])]);
      const { rows } = await client.query<{ project_id: string; request_hash: string }>(`
        SELECT project_id, request_hash FROM cad_owner_appearance_requests WHERE owner_key=$1 AND request_key=$2
      `, [owner, requestKey]);
      const prior = rows[0];
      if (prior) {
        if (prior.request_hash !== requestHash)
          throw new WebError(409, `Ключ повтора уже использован для другого сохранения ${subject}.`);
        if (nativeRead) {
          const replay = await this.nativeSourceStatus(client, owner, projectId, baseRevisionId, nativeRead.operation);
          if (!replay.same_import) throw new WebError(409, nativeReadOperations[nativeRead.operation].stale);
          if (replay.import_job_id !== nativeRead.id || replay.source_format !== 'b3d' || replay.source_sha256 !== modelSha256)
            throw new WebError(409, changedNativeSource);
        }
        return this.readProject(client, owner, prior.project_id);
      }

      const { rows: gate } = await client.query<{ paused: boolean }>(
        'SELECT paused FROM web_release_gate WHERE singleton FOR SHARE',
      );
      if (!gate[0] || gate[0].paused) throw new WebError(503, 'Сайт обновляется. Повторите сохранение через минуту.');
      await this.lockProjectForImport(client, owner, projectId, baseRevisionId,
        nativeRead ? nativeReadOperations[nativeRead.operation].stale : `Редакция проекта изменилась. Выберите актуальную перед сохранением ${subject}.`);
      const { rows: source } = await client.query<{
        scene: Scene | null; scene_object_sha256: string | null; source_sha256: string | null;
        import_job_id: string; source_format: CadSourceFormat;
      }>(`
        SELECT r.scene, r.scene_object_sha256, r.import_job_id, j.source_format,
          CASE WHEN $3::boolean THEN COALESCE(j.source_object_sha256, encode(sha256(j.source),'hex')) END AS source_sha256
        FROM cad_revisions r
        JOIN cad_import_jobs j ON j.project_id=r.project_id AND j.id=r.import_job_id AND j.status='ready'
        WHERE r.project_id=$1 AND r.id=$2 AND r.kind='import'
        ${nativeRead ? 'FOR SHARE OF j' : ''}
      `, [projectId, baseRevisionId, modelSha256 !== undefined]);
      if (!source[0]) throw new WebError(404, 'Редакция не найдена.');
      if (nativeRead && (source[0].import_job_id !== nativeRead.id || source[0].source_format !== 'b3d'))
        throw new WebError(409, changedNativeSource);
      if (modelSha256 !== undefined && source[0].source_sha256 !== modelSha256) {
        throw new WebError(409, nativeRead ? changedNativeSource : 'Пакет текстур относится к другому исходному файлу модели.');
      }
      if (nativeRead?.operation === 'camera') await this.lockNativeCameraSession(client, owner, nativeRead.sessionHash);
      if (apply) await apply(client, await loadCadScene(this.objects, source[0].scene, source[0].scene_object_sha256));
      await client.query(`
        INSERT INTO cad_owner_appearance_requests (owner_key, request_key, request_hash, project_id) VALUES ($1,$2,$3,$4)
      `, [owner, requestKey, requestHash, projectId]);
      return this.readProject(client, owner, projectId);
    });
  }

  private async lockNativeCameraSession(client: PoolClient, owner: string, sessionHash: string) {
    // Выход из аккаунта сериализуется с короткой записью ракурса.
    const session = await client.query(`
      SELECT s.token_hash FROM web_sessions s
      WHERE s.token_hash=$1 AND s.owner_key=$2 AND s.expires_at>clock_timestamp()
        AND ((s.account_id IS NULL AND s.invite_hash IS NOT NULL) OR EXISTS (
          SELECT 1 FROM web_accounts a WHERE a.id=s.account_id AND a.role='master'
            AND $2='organization:' || a.organization_id::text
        ))
      FOR SHARE OF s
    `, [sessionHash, owner]);
    if (!session.rowCount) throw new WebError(401, 'Войдите в PERO CAD.');
  }

  private validateImportMetadata(input: CadImportMetadata) {
    if (!/^[a-z0-9._:-]{1,128}$/i.test(input.requestKey))
      throw new WebError(400, 'Для загрузки требуется заголовок Idempotency-Key.');
    if (!input.sourceName.trim() || input.sourceName.length > 255 || /[\u0000-\u001f/\\]/u.test(input.sourceName))
      throw new WebError(400, 'Укажите имя CAD-файла.');
    if (input.sourceFormat !== 'b3d' && input.sourceFormat !== 'skp')
      throw new WebError(415, 'Выберите файл B3D или SKP.');
    if (!input.projectId && input.baseRevisionId)
      throw new WebError(400, 'Укажите проект для замены модели.');
  }

  async queueImport(owner: string, input: CadImportRequest): Promise<CadProject> {
    this.validateImportMetadata(input);
    if (!input.source.length) throw new WebError(400, 'Выберите непустой CAD-файл.');
    if (input.source.length > CAD_UPLOAD_LIMIT) throw new WebError(413, 'Размер CAD-файла превышает 32 МиБ.');
    const requestHash = createHash('sha256').update(cadImportFingerprintPrefix(input)).update(input.source).digest('hex');
    return this.transaction(client => this.enqueueImport(client, owner, input, requestHash, async () => {
      const digest = await this.objects?.put(input.source) ?? null;
      return { inline: digest === null ? input.source : null, digest };
    }));
  }

  async queueUploadedImport(client: PoolClient, owner: string, input: CadUploadedImportRequest): Promise<CadProject> {
    this.validateImportMetadata(input);
    if (!this.objects) throw new WebError(503, 'Хранилище CAD временно недоступно.');
    if (![input.sourceSha256, input.requestHash].every(hash => typeof hash === 'string' && /^[0-9a-f]{64}(?![\s\S])/u.test(hash))) {
      throw new WebError(400, 'Не удалось проверить контрольные суммы загрузки.');
    }
    return this.enqueueImport(client, owner, input, input.requestHash, () => ({ inline: null, digest: input.sourceSha256 }));
  }

  private async enqueueImport(client: PoolClient, owner: string, input: CadImportMetadata, requestHash: string,
    storage: () => { inline: Buffer | null; digest: string | null } | Promise<{ inline: Buffer | null; digest: string | null }>): Promise<CadProject> {
    // Первый импорт создаёт проект. Сериализация повтора по ключу владельца защищает от двойного создания.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [JSON.stringify(['cad-import', owner, input.requestKey])]);
    const { rows: previous } = await client.query<{ project_id: string; request_hash: string }>(
      'SELECT project_id, request_hash FROM cad_import_jobs WHERE owner_key=$1 AND request_key=$2',
      [owner, input.requestKey],
    );
    if (previous[0]) {
      if (previous[0].request_hash !== requestHash)
        throw new WebError(409, 'Ключ повтора уже использован для другой загрузки.');
      return this.readProject(client, owner, previous[0].project_id);
    }

    const { rows: gate } = await client.query<{ paused: boolean }>(
      'SELECT paused FROM web_release_gate WHERE singleton FOR SHARE',
    );
    if (!gate[0] || gate[0].paused) throw new WebError(503, 'Сайт обновляется. Повторите загрузку через минуту.');

    const projectId = input.projectId
      ? await this.lockProjectForImport(client, owner, input.projectId, input.baseRevisionId)
      : await this.createProject(client, owner, input.sourceName);
    const { inline, digest } = await storage();
    await client.query(`
      INSERT INTO cad_import_jobs
        (project_id, owner_key, base_revision_id, request_key, request_hash, source_name, source_format, source, source_object_sha256)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    `, [projectId, owner, input.baseRevisionId ?? null, input.requestKey, requestHash,
      input.sourceName, input.sourceFormat, inline, digest]);
    await client.query('UPDATE cad_projects SET updated_at=clock_timestamp() WHERE id=$1', [projectId]);
    return this.readProject(client, owner, projectId);
  }

  async claimImport(): Promise<CadImportJob | null>;
  async claimImport(streaming: true): Promise<CadStreamImportJob | null>;
  async claimImport(streaming = false): Promise<CadStreamImportJob | null> {
    const { rows } = await this.pool.query<{
      id: string; lease_token: string; source_name: string; source_format: CadSourceFormat;
      source: Buffer | null; source_object_sha256: string | null;
    }>(`
      WITH exhausted AS (
        SELECT id FROM cad_import_jobs
        WHERE status='running' AND lease_until<=clock_timestamp() AND attempts >= $1
        FOR UPDATE SKIP LOCKED
      ), expired AS (
        UPDATE cad_import_jobs j
        SET status='failed', error=$4, source=NULL, source_object_sha256=NULL,
            completed_at=clock_timestamp(), lease_token=NULL, lease_until=NULL
        FROM exhausted WHERE exhausted.id=j.id
      ), next_job AS (
        SELECT id FROM cad_import_jobs
        WHERE attempts < $1 AND (
          (status='queued' AND (storage_retry_at IS NULL OR storage_retry_at<=clock_timestamp()))
          OR (status='running' AND lease_until<=clock_timestamp())
        )
        ORDER BY position LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE cad_import_jobs j
      SET status='running', attempts=attempts+1, lease_token=$2,
          lease_until=clock_timestamp()+make_interval(secs => $3), storage_retry_at=NULL
      FROM next_job WHERE next_job.id=j.id
      RETURNING j.id, j.lease_token, j.source_name, j.source_format, j.source, j.source_object_sha256
    `, [MAX_IMPORT_ATTEMPTS, randomUUID(), IMPORT_LEASE_SECONDS, expiredImport]);
    const row = rows[0];
    if (!row) return null;
    const claim = { id: row.id, leaseToken: row.lease_token };
    const data = streaming
      ? openCadBytes(this.objects, row.source, row.source_object_sha256).then(result => result.data)
      : loadCadBytes(this.objects, row.source, row.source_object_sha256);
    const source = await data.catch(error => this.retryStorageFailure(claim, error));
    return { ...claim, sourceName: row.source_name, sourceFormat: row.source_format, source };
  }

  async finishImport(job: Pick<CadImportJob, 'id' | 'leaseToken'>, result: CadImportOutcome): Promise<boolean> {
    const nativeRead: NativeReadOperation[] = [];
    if (!('error' in result)) {
      if (result.nativeMotionsRead === true) nativeRead.push('motions');
      if (result.nativeCameraRead === true) nativeRead.push('camera');
    }
    const prepared = 'error' in result ? { error: safeError(result.error) }
      : await this.prepareImportedProjection(result).catch(error => this.retryStorageFailure(job, error));
    return this.transaction(async client => {
      // Запись редакций сериализуется блокировкой проекта, как при добавлении импорта.
      const { rows: projects } = await client.query<{ id: string }>(`
        SELECT p.id FROM cad_projects p JOIN cad_import_jobs j ON j.project_id=p.id
        WHERE j.id=$1 AND j.status='running' AND j.lease_token=$2 FOR UPDATE OF p
      `, [job.id, job.leaseToken]);
      if (!projects[0]) return false;
      const projectId = projects[0].id;
      const { rows: jobs } = await client.query<{ base_revision_id: string | null; owner_key: string; source_sha256: string | null }>(`
        SELECT base_revision_id, owner_key, CASE WHEN $4::boolean AND source_format='b3d'
          THEN COALESCE(source_object_sha256, encode(sha256(source),'hex')) END AS source_sha256
        FROM cad_import_jobs
        WHERE id=$1 AND project_id=$2 AND status='running' AND lease_token=$3 AND lease_until>clock_timestamp()
        FOR UPDATE
      `, [job.id, projectId, job.leaseToken, nativeRead.length > 0]);
      if (!jobs[0]) return false;

      let error: string | null = null;
      if ('error' in prepared) {
        error = prepared.error;
      } else {
        const head = await this.latestRevision(client, projectId);
        if ((head?.id ?? null) !== jobs[0].base_revision_id) {
          error = staleRevision;
        } else {
          await client.query(`
            INSERT INTO cad_revisions (project_id, import_job_id, number, scene, glb, scene_object_sha256, glb_object_sha256)
            VALUES ($1,$2,$3,$4,$5,$6,$7)
          `, [projectId, job.id, (head?.number ?? 0) + 1, prepared.scene, prepared.glb,
            prepared.sceneObject, prepared.glbObject]);
          if (jobs[0].source_sha256) {
            for (const operation of nativeRead) {
              const { requestKey, requestHash } = nativeReadIdentity(operation, projectId, job.id, jobs[0].source_sha256);
              await client.query(`
                INSERT INTO cad_owner_appearance_requests (owner_key, request_key, request_hash, project_id) VALUES ($1,$2,$3,$4)
              `, [jobs[0].owner_key, requestKey, requestHash, projectId]);
            }
          }
        }
      }
      await client.query(`
        UPDATE cad_import_jobs
        SET status=$2, error=$3, source=CASE WHEN $3::text IS NULL THEN source ELSE NULL END,
            source_object_sha256=CASE WHEN $3::text IS NULL THEN source_object_sha256 ELSE NULL END,
            completed_at=clock_timestamp(), lease_token=NULL, lease_until=NULL
        WHERE id=$1
      `, [job.id, error === null ? 'ready' : 'failed', error]);
      await client.query('UPDATE cad_projects SET updated_at=clock_timestamp() WHERE id=$1', [projectId]);
      return true;
    });
  }

  async revisionAsset(owner: string, projectId: string, revisionId: string, kind: CadAssetKind): Promise<CadRevisionAsset> {
    const row = await this.revisionAssetRow(owner, projectId, revisionId, kind);
    const data = kind === 'scene'
      ? await loadCadScene(this.objects, row.inline as Scene | null, row.object_sha256)
      : await loadCadBytes(this.objects, row.inline as Buffer | null, row.object_sha256);
    return { data, sourceName: row.sourceName, sourceFormat: row.sourceFormat };
  }

  async ownedDrawingScene(owner: string, projectId: string, revisionId: string): Promise<{ revisionId: string; number: number; scene: Scene }> {
    const row = await this.revisionAssetRow(owner, projectId, revisionId, 'scene');
    return { revisionId, number: row.number, scene: await loadCadScene(this.objects, row.inline as Scene | null, row.object_sha256) };
  }

  async openOriginal(owner: string, projectId: string, revisionId: string): Promise<{
    data: Buffer | Readable; size: number; sourceName: string;
  }> {
    const row = await this.revisionAssetRow(owner, projectId, revisionId, 'source');
    const file = await openCadBytes(this.objects, row.inline as Buffer | null, row.object_sha256);
    return { ...file, sourceName: row.sourceName };
  }

  private async revisionAssetRow(owner: string, projectId: string, revisionId: string, kind: CadAssetKind) {
    const columns = kind === 'scene' ? 'r.scene AS inline, r.scene_object_sha256 AS object_sha256'
      : kind === 'glb' ? 'r.glb AS inline, r.glb_object_sha256 AS object_sha256'
      : kind === 'source' ? 'j.source AS inline, j.source_object_sha256 AS object_sha256' : null;
    if (!columns) throw new WebError(404, 'Файл редакции не найден.');
    const { rows } = await this.pool.query<{
      inline: Scene | Buffer | null; object_sha256: string | null; sourceName: string; sourceFormat: CadSourceFormat; number: number;
    }>(`
      SELECT ${columns}, j.source_name AS "sourceName", j.source_format AS "sourceFormat", r.number
      FROM cad_revisions r
      JOIN cad_import_jobs j ON j.id=r.import_job_id AND j.project_id=r.project_id AND j.status='ready'
      JOIN cad_projects p ON p.id=r.project_id AND p.kind='import'
      WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3
    `, [owner, projectId, revisionId]);
    const row = rows[0];
    if (!row) throw new WebError(404, 'Файл редакции не найден.');
    return row;
  }

  private async prepareImportedProjection(result: { scene: Scene; glb: Buffer }) {
    const json = JSON.stringify(result.scene);
    if (!this.objects) return { scene: json, glb: result.glb, sceneObject: null, glbObject: null };
    const [sceneObject, glbObject] = await Promise.all([
      this.objects.put(Buffer.from(json)), this.objects.put(result.glb),
    ]);
    return { scene: null, glb: null, sceneObject, glbObject };
  }

  async retryStorageFailure(claim: Pick<CadImportJob, 'id' | 'leaseToken'>, error: unknown): Promise<never> {
    if (error instanceof WebError && error.statusCode === 503) {
      // При сбое тома сохраняем ссылку и квоту попыток конвертации.
      await this.pool.query(`
        UPDATE cad_import_jobs
        SET status='queued', attempts=attempts-1, lease_token=NULL, lease_until=NULL,
            storage_retry_at=clock_timestamp()+make_interval(secs => $3)
        WHERE id=$1 AND status='running' AND lease_token=$2
      `, [claim.id, claim.leaseToken, STORAGE_RETRY_SECONDS]);
    }
    throw error;
  }

  private async readOwnerAppearance(db: Queryable, scope: AppearanceScope, revisionId: string): Promise<CadOwnerAppearance[]> {
    const { join, where, values } = scopedAppearanceRevision(scope, revisionId);
    const { rows } = await db.query<{ appearance: CadOwnerAppearance[] }>(`
      SELECT COALESCE((
        SELECT jsonb_agg(jsonb_build_object('partId', a.part_id, 'decorId', a.decor_id,
          'imageSha256', a.image_sha256, 'scaleMm', a.scale_mm, 'scaleMmY', a.scale_mm_y,
          'rotationDeg', a.rotation_deg) ORDER BY a.part_id COLLATE "C")
        FROM cad_owner_appearance a WHERE a.project_id=r.project_id AND a.revision_id=r.id
      ), '[]'::jsonb) AS appearance
      FROM cad_revisions r ${join} WHERE ${where}
    `, values);
    if (!rows[0]) throw appearanceNotFound(scope);
    return rows[0].appearance.map(({ partId, decorId, imageSha256, scaleMm, scaleMmY, rotationDeg }) =>
      ({ partId, decorId, imageSha256, scaleMm, scaleMmY, rotationDeg }));
  }

  private async readOwnerAppearanceImage(scope: AppearanceScope, revisionId: string,
    imageSha256: string): Promise<CadOwnerAppearanceImage> {
    if (!appearanceImageHash.test(imageSha256)) throw appearanceNotFound(scope);
    const { join, where, values } = scopedAppearanceRevision(scope, revisionId);
    const { rows } = await this.pool.query<CadOwnerAppearanceImage>(`
      SELECT i.bytes, i.mime_type AS "mimeType" FROM cad_owner_appearance_assets i
      WHERE i.image_sha256=$${values.length + 1} AND EXISTS (
        SELECT 1 FROM cad_revisions r ${join}
        JOIN cad_owner_appearance a ON a.project_id=r.project_id AND a.revision_id=r.id
        WHERE ${where} AND a.image_sha256=i.image_sha256
      )
    `, [...values, imageSha256]);
    if (!rows[0]) throw appearanceNotFound(scope);
    return rows[0];
  }

  private async saveOwnerAppearance(client: PoolClient, owner: string, projectId: string, baseRevisionId: string,
    requested: ReadonlyMap<string, string | null>, prepared: readonly CadPreparedOwnerAppearance[]) {
    const old = await this.readOwnerAppearance(client, { owner, projectId }, baseRevisionId);
    const next = await this.mergeOwnerAppearance(client, old, requested, prepared);
    if (JSON.stringify(old) !== JSON.stringify(next)) {
      await this.appendDerivedRevision(client, projectId, baseRevisionId, { appearance: next });
    }
  }

  private async mergeOwnerAppearance(client: PoolClient, old: readonly CadOwnerAppearance[],
    requested: ReadonlyMap<string, string | null>, prepared: readonly CadPreparedOwnerAppearance[]) {
    const saved = new Map(old.map(item => [item.partId, item]));
    const unprocessed = new Set(requested.keys());
    const frozen = new Map<string, CadOwnerAppearanceImage | undefined>();
    for (const { partId, appearance, asset } of prepared) {
      if (!unprocessed.delete(partId) || (appearance?.decorId ?? null) !== requested.get(partId))
        throw invalidPreparedAppearance();
      if (appearance === null) {
        saved.delete(partId);
        continue;
      }
      const { decorId, imageSha256, scaleMm, scaleMmY, rotationDeg } = appearance;
      if (!appearanceImageHash.test(imageSha256) || ![scaleMm, scaleMmY, rotationDeg].every(Number.isFinite) ||
          scaleMm <= 0 || scaleMmY <= 0) throw invalidPreparedAppearance();
      if (!frozen.has(imageSha256) || (asset && frozen.get(imageSha256) !== asset)) {
        await this.freezeAppearanceImage(client, imageSha256, asset);
        frozen.set(imageSha256, asset);
      }
      saved.set(partId, { partId, decorId, imageSha256, scaleMm, scaleMmY, rotationDeg });
    }
    if (unprocessed.size) throw invalidPreparedAppearance();
    return [...saved.values()].sort((a, b) => a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0);
  }

  private async freezeAppearanceImage(client: PoolClient, imageSha256: string, asset?: CadOwnerAppearanceImage) {
    if (!asset) {
      const present = await client.query('SELECT 1 FROM cad_owner_appearance_assets WHERE image_sha256=$1', [imageSha256]);
      if (!present.rowCount) throw invalidPreparedAppearance();
      return;
    }
    const { bytes, mimeType } = asset;
    if (!bytes.length || bytes.length > MAX_APPEARANCE_IMAGE_BYTES ||
        (mimeType !== 'image/png' && mimeType !== 'image/jpeg') ||
        createHash('sha256').update(bytes).digest('hex') !== imageSha256) {
      throw invalidPreparedAppearance();
    }
    await client.query(`
      INSERT INTO cad_owner_appearance_assets (image_sha256, bytes, mime_type)
      VALUES ($1,$2,$3) ON CONFLICT (image_sha256) DO NOTHING
    `, [imageSha256, bytes, mimeType]);
  }

  private async appendDerivedRevision(client: PoolClient, projectId: string, baseRevisionId: string,
    { appearance, scene }: { appearance?: readonly CadOwnerAppearance[]; scene?: Scene }) {
    const json = scene === undefined ? null : JSON.stringify(scene);
    const sceneObject = json === null ? null : await this.objects?.put(Buffer.from(json)) ?? null;
    const { rows } = await client.query<{ id: string }>(`
      INSERT INTO cad_revisions (
        project_id, import_job_id, number, scene, glb, scene_object_sha256, glb_object_sha256,
        appearance_parent_revision_id, appearance_parent_revision_number
      )
      SELECT r.project_id, r.import_job_id, r.number + 1,
        CASE WHEN $4::text IS NOT NULL THEN NULL ELSE COALESCE($3::jsonb,r.scene) END, r.glb,
        CASE WHEN $3::jsonb IS NULL THEN COALESCE($4::text,r.scene_object_sha256) ELSE NULL END, r.glb_object_sha256,
        r.id, r.number
      FROM cad_revisions r WHERE r.project_id=$1 AND r.id=$2 AND r.kind='import'
      RETURNING id
    `, [projectId, baseRevisionId, sceneObject === null ? json : null, sceneObject]);
    const revisionId = rows[0].id;
    if (appearance === undefined) {
      await client.query(`
        INSERT INTO cad_owner_appearance (
          project_id, revision_id, part_id, decor_id, image_sha256, scale_mm, scale_mm_y, rotation_deg
        )
        SELECT project_id,$2,part_id,decor_id,image_sha256,scale_mm,scale_mm_y,rotation_deg
        FROM cad_owner_appearance WHERE project_id=$1 AND revision_id=$3
      `, [projectId, revisionId, baseRevisionId]);
    } else await client.query(`
      INSERT INTO cad_owner_appearance (
        project_id, revision_id, part_id, decor_id, image_sha256, scale_mm, scale_mm_y, rotation_deg
      )
      SELECT $1,$2,a."partId",a."decorId",a."imageSha256",a."scaleMm",a."scaleMmY",a."rotationDeg"
      FROM jsonb_to_recordset($3::jsonb) AS a(
        "partId" text, "decorId" text, "imageSha256" text, "scaleMm" double precision,
        "scaleMmY" double precision, "rotationDeg" double precision
      )
    `, [projectId, revisionId, JSON.stringify(appearance)]);
    await client.query('UPDATE cad_projects SET updated_at=clock_timestamp() WHERE id=$1', [projectId]);
  }

  private async readProject(db: Queryable, owner: string, projectId: string): Promise<CadProject> {
    const { rows } = await db.query<ProjectDetailRow>(`
      SELECT ${summaryColumns}, latest.error,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', r.id, 'number', r.number, 'createdAt', r.created_at,
            'sourceName', j.source_name, 'sourceFormat', j.source_format
          )
            || CASE WHEN motions.request_key IS NULL THEN '{}'::jsonb ELSE '{"nativeMotionsRead":true}'::jsonb END
            || CASE WHEN camera.request_key IS NULL THEN '{}'::jsonb ELSE '{"nativeCameraRead":true}'::jsonb END
            ORDER BY r.number DESC)
          FROM cad_revisions r
          JOIN cad_import_jobs j ON j.id=r.import_job_id AND j.project_id=r.project_id
          LEFT JOIN cad_owner_appearance_requests motions ON j.source_format='b3d' AND motions.owner_key=p.owner_key
            AND motions.project_id=p.id AND motions.request_key=$3 || j.id::text
          LEFT JOIN cad_owner_appearance_requests camera ON j.source_format='b3d' AND camera.owner_key=p.owner_key
            AND camera.project_id=p.id AND camera.request_key=$4 || j.id::text
          WHERE r.project_id=p.id
        ), '[]'::jsonb) AS revisions
      ${latestJob}
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='import'
    `, [owner, projectId, nativeReadOperations.motions.prefix, nativeReadOperations.camera.prefix]);
    const row = rows[0];
    if (!row) throw new WebError(404, 'Проект не найден.');
    return {
      ...summary(row), error: row.error,
      revisions: row.revisions.map(revision => ({ ...revision, createdAt: new Date(revision.createdAt).toISOString() })),
    };
  }

  private async createProject(client: PoolClient, owner: string, sourceName: string): Promise<string> {
    const name = sourceName.replace(/\.(?:b3d|skp)$/iu, '').trim() || 'Модель';
    const { rows } = await client.query<{ id: string }>(
      'INSERT INTO cad_projects (owner_key,name) VALUES ($1,$2) RETURNING id', [owner, name],
    );
    return rows[0].id;
  }

  private async lockProjectForImport(client: PoolClient, owner: string, projectId: string, baseRevisionId?: string, staleMessage = staleRevision) {
    const project = await client.query(
      "SELECT id FROM cad_projects WHERE owner_key=$1 AND id=$2 AND kind='import' FOR UPDATE", [owner, projectId],
    );
    if (!project.rowCount) throw new WebError(404, 'Проект не найден.');
    const head = await this.latestRevision(client, projectId);
    if (head?.id !== baseRevisionId) throw new WebError(409, staleMessage);
    const active = await client.query(
      "SELECT 1 FROM cad_import_jobs WHERE project_id=$1 AND status IN ('queued','running')", [projectId],
    );
    if (active.rowCount) throw new WebError(409, 'Модель уже обрабатывается.');
    return projectId;
  }

  private async latestRevision(client: PoolClient, projectId: string) {
    const { rows } = await client.query<{ id: string; number: number }>(
      'SELECT id, number FROM cad_revisions WHERE project_id=$1 ORDER BY number DESC LIMIT 1', [projectId],
    );
    return rows[0];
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
