import type { Pool } from 'pg';
import { loadCadBytes, loadCadScene, type CadObjects } from './cad-objects.js';
import { WebError, type Scene } from './types.js';

type AssignmentRow = {
  id: string;
  project_id: string;
  project_name: string;
  revision_id: string;
  number: number;
  assigned_at: Date;
};

type MasterAssignmentRow = AssignmentRow & { assembler_id: string; assembler_email: string };
type AssignmentAsset = { scene: Scene; glb: Buffer };

const assignmentColumns = `
  assignment.id, assignment.project_id, project.name AS project_name, assignment.revision_id,
  r.number, assignment.assigned_at
`;

// Одна проверка сессии, назначения и редакции для карточек, геометрии и текстур.
const assemblyAssignmentJoin = `
  JOIN cad_assembly_assignments assignment
    ON assignment.project_id=r.project_id AND assignment.revision_id=r.id AND assignment.revoked_at IS NULL
  JOIN cad_projects project ON project.id=assignment.project_id AND project.kind='import'
    AND project.owner_key=assignment.owner_key
  JOIN cad_import_jobs model ON model.project_id=r.project_id AND model.id=r.import_job_id AND model.status='ready'
  JOIN web_accounts assembler ON assembler.id=assignment.assembler_id
    AND assembler.organization_id=assignment.organization_id AND assembler.role='assembler'
    AND NOT assembler.must_change_password
  JOIN web_sessions assembly_session ON assembly_session.account_id=assembler.id AND assembly_session.expires_at>now()
`;
const assemblySession = 'assembly_session.token_hash=$1';

function activeAssignmentScope(sessionHash: string, assignmentId: string) {
  return {
    join: assemblyAssignmentJoin,
    where: `${assemblySession} AND assignment.id=$2`,
    values: [sessionHash, assignmentId],
  };
}

export function assignedRevisionScope(sessionHash: string, assignmentId: string, revisionId: string) {
  const scope = activeAssignmentScope(sessionHash, assignmentId);
  return { ...scope, where: `${scope.where} AND r.id=$3`, values: [...scope.values, revisionId] };
}

export function assignmentNotFound() {
  return new WebError(404, 'Назначение или его редакция недоступны.');
}

function assignmentView(row: AssignmentRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.project_name,
    revision: { id: row.revision_id, number: row.number },
    assignedAt: row.assigned_at.toISOString(),
  };
}

function masterAssignmentView(row: MasterAssignmentRow) {
  return { ...assignmentView(row), assembler: { id: row.assembler_id, email: row.assembler_email } };
}

export class CadAssemblyStore {
  constructor(private readonly pool: Pool, private readonly objects?: CadObjects) {}

  async listForMaster(organizationId: string, projectId: string) {
    const { rows } = await this.pool.query<MasterAssignmentRow | { id: null }>(`
      SELECT ${assignmentColumns}, assembler.id AS assembler_id, assembler.email AS assembler_email
      FROM cad_projects project
      LEFT JOIN (
        cad_assembly_assignments assignment
        JOIN cad_revisions r ON r.project_id=assignment.project_id AND r.id=assignment.revision_id
        JOIN web_accounts assembler ON assembler.id=assignment.assembler_id
          AND assembler.organization_id=assignment.organization_id AND assembler.role='assembler'
      ) ON assignment.project_id=project.id AND assignment.organization_id=$1 AND assignment.revoked_at IS NULL
      WHERE project.id=$2 AND project.owner_key=$3 AND project.kind='import'
      ORDER BY assembler.email, assignment.id
    `, [organizationId, projectId, `organization:${organizationId}`]);
    if (!rows[0]) throw new WebError(404, 'Проект не найден.');
    return rows.flatMap(row => row.id === null ? [] : [masterAssignmentView(row)]);
  }

  async assign(organizationId: string, projectId: string, assemblerId: string, revisionId: string) {
    const { rows } = await this.pool.query<MasterAssignmentRow>(`
      WITH eligible AS (
        SELECT p.id AS project_id, p.name AS project_name, r.id AS revision_id, r.number,
               a.id AS assembler_id, a.organization_id, a.email AS assembler_email
        FROM cad_projects p
        JOIN cad_revisions r ON r.project_id=p.id AND r.id=$4
        JOIN cad_import_jobs j ON j.project_id=r.project_id AND j.id=r.import_job_id AND j.status='ready'
        JOIN web_accounts a ON a.id=$3 AND a.organization_id=$1 AND a.role='assembler'
        WHERE p.id=$2 AND p.owner_key=$5 AND p.kind='import'
      ), granted AS (
        INSERT INTO cad_assembly_assignments (project_id, revision_id, assembler_id, organization_id)
        SELECT project_id, revision_id, assembler_id, organization_id FROM eligible
        ON CONFLICT (project_id, assembler_id) WHERE revoked_at IS NULL DO UPDATE
          SET revision_id=excluded.revision_id,
              assigned_at=CASE WHEN cad_assembly_assignments.revision_id=excluded.revision_id
                THEN cad_assembly_assignments.assigned_at ELSE clock_timestamp() END
        RETURNING id, project_id, assigned_at
      )
      SELECT granted.id, eligible.*, granted.assigned_at
      FROM granted JOIN eligible ON eligible.project_id=granted.project_id
    `, [organizationId, projectId, assemblerId, revisionId, `organization:${organizationId}`]);
    if (!rows[0]) throw new WebError(404, 'Проект, редакция или сборщик не найдены.');
    return masterAssignmentView(rows[0]);
  }

  async revoke(organizationId: string, projectId: string, assignmentId: string): Promise<void> {
    const result = await this.pool.query(`
      UPDATE cad_assembly_assignments assignment SET revoked_at=clock_timestamp()
      FROM cad_projects project
      WHERE project.id=$2 AND project.owner_key=$4 AND project.kind='import'
        AND assignment.project_id=project.id AND assignment.organization_id=$1 AND assignment.id=$3
        AND assignment.revoked_at IS NULL
    `, [organizationId, projectId, assignmentId, `organization:${organizationId}`]);
    if (!result.rowCount) throw assignmentNotFound();
  }

  async listForAssembler(sessionHash: string) {
    const { rows } = await this.pool.query<AssignmentRow>(`
      SELECT ${assignmentColumns}
      FROM cad_revisions r ${assemblyAssignmentJoin}
      WHERE ${assemblySession}
      ORDER BY assignment.assigned_at DESC, assignment.id
    `, [sessionHash]);
    return rows.map(assignmentView);
  }

  async getForAssembler(sessionHash: string, assignmentId: string) {
    const { join, where, values } = activeAssignmentScope(sessionHash, assignmentId);
    const { rows } = await this.pool.query<AssignmentRow>(`
      SELECT ${assignmentColumns}
      FROM cad_revisions r ${join} WHERE ${where}
    `, values);
    if (!rows[0]) throw assignmentNotFound();
    return assignmentView(rows[0]);
  }

  async assignedScene(sessionHash: string, assignmentId: string): Promise<{ revisionId: string; number: number; scene: Scene }> {
    const { revision_id, number, data, digest } = await this.readAsset('scene', activeAssignmentScope(sessionHash, assignmentId));
    return { revisionId: revision_id, number, scene: await loadCadScene(this.objects, data, digest) };
  }

  async assignedRevisionScene(sessionHash: string, projectId: string, revisionId: string) {
    const { assignment_id, number, data, digest } = await this.readAsset('scene', {
      join: assemblyAssignmentJoin,
      where: `${assemblySession} AND r.project_id=$2 AND r.id=$3`,
      values: [sessionHash, projectId, revisionId],
    });
    return { assignmentId: assignment_id, number, scene: await loadCadScene(this.objects, data, digest) };
  }

  async asset(sessionHash: string, assignmentId: string, revisionId: string, kind: 'scene' | 'glb'): Promise<Scene | Buffer> {
    const scope = assignedRevisionScope(sessionHash, assignmentId, revisionId);
    if (kind === 'scene') {
      const { data, digest } = await this.readAsset(kind, scope);
      return loadCadScene(this.objects, data, digest);
    }
    if (kind === 'glb') {
      const { data, digest } = await this.readAsset(kind, scope);
      return loadCadBytes(this.objects, data, digest);
    }
    throw assignmentNotFound();
  }

  private async readAsset<Kind extends keyof AssignmentAsset>(kind: Kind, { join, where, values }: ReturnType<typeof assignedRevisionScope>) {
    const column = kind === 'scene' ? 'r.scene' : 'r.glb';
    const { rows } = await this.pool.query<{ assignment_id: string; revision_id: string; number: number;
      data: AssignmentAsset[Kind] | null; digest: string | null }>(`
      SELECT assignment.id AS assignment_id, r.id AS revision_id, r.number, ${column} AS data, ${column}_object_sha256 AS digest
      FROM cad_revisions r ${join} WHERE ${where}
    `, values);
    const row = rows[0];
    if (!row || (!row.data && !row.digest)) throw assignmentNotFound();
    return row;
  }
}
