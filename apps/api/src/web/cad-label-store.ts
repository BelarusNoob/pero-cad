import type { Pool } from 'pg';
import type { CadOffcutLabel } from '../../../../packages/web-model/src/cad-label-types.js';
import { WebError } from './types.js';

type RevisionKey = { projectId: string; revisionId: string };
type OwnedRevision = RevisionKey & { ownerKey: string };

export function staleCuttingLabelVersion() {
  return new WebError(409, 'Версия раскроя изменилась. Откройте сохранённую карту и повторите выпуск бирок.');
}

export class CadLabelStore {
  constructor(private readonly pool: Pool) {}

  async offcuts({ projectId, revisionId }: RevisionKey): Promise<CadOffcutLabel[]> {
    const { rows } = await this.pool.query<{ snapshot: CadOffcutLabel }>(`
      SELECT snapshot FROM cad_offcut_labels WHERE project_id=$1 AND revision_id=$2
      ORDER BY cutting_version DESC, position
    `, [projectId, revisionId]);
    return rows.map(({ snapshot }) => snapshot);
  }

  async offcut({ projectId, revisionId }: RevisionKey, key: string): Promise<CadOffcutLabel | undefined> {
    const { rows } = await this.pool.query<{ snapshot: CadOffcutLabel }>(`
      SELECT snapshot FROM cad_offcut_labels WHERE project_id=$1 AND revision_id=$2 AND label_key=$3
    `, [projectId, revisionId, key]);
    return rows[0]?.snapshot;
  }

  async issueOffcuts({ ownerKey, projectId, revisionId }: OwnedRevision, version: number, labels: CadOffcutLabel[]) {
    // Блокировка черновика не даёт выпустить рассчитанные бирки после сохранения другой версии.
    // Первая запись выпуска закрепляет состав и данные всех бирок этой версии.
    const { rows } = await this.pool.query<{ owned: boolean; current: boolean }>(`
      WITH target AS (
        SELECT p.id AS project_id, r.id AS revision_id
        FROM cad_projects p
        JOIN cad_revisions r ON r.project_id=p.id AND r.kind='import'
        JOIN cad_import_jobs j ON j.project_id=p.id AND j.id=r.import_job_id AND j.status='ready'
        WHERE p.owner_key=$1 AND p.id=$2 AND r.id=$3 AND p.kind='import'
        FOR SHARE OF p,r,j
      ), active_cut AS (
        SELECT draft.project_id, draft.revision_id, draft.version
        FROM target JOIN cad_cut_drafts draft USING (project_id, revision_id)
        WHERE draft.version=$4::integer
        FOR SHARE OF draft
      ), issued AS (
        INSERT INTO cad_offcut_label_issues (project_id, revision_id, cutting_version)
        SELECT project_id, revision_id, version FROM active_cut
        ON CONFLICT (project_id, revision_id, cutting_version) DO NOTHING
        RETURNING project_id, revision_id, cutting_version
      ), stored AS (
        INSERT INTO cad_offcut_labels (project_id, revision_id, cutting_version, label_key, position, snapshot)
        SELECT issued.project_id, issued.revision_id, issued.cutting_version, entry.snapshot->>'key', entry.position, entry.snapshot
        FROM issued CROSS JOIN jsonb_array_elements($5::jsonb) WITH ORDINALITY AS entry(snapshot, position)
      )
      SELECT EXISTS (SELECT 1 FROM target) AS owned, EXISTS (SELECT 1 FROM active_cut) AS current
    `, [ownerKey, projectId, revisionId, version, JSON.stringify(labels)]);
    if (!rows[0]?.owned) throw new WebError(404, 'Редакция для выпуска бирок не найдена.');
    if (!rows[0].current) throw staleCuttingLabelVersion();
  }
}
