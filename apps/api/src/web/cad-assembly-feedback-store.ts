import type { Pool } from 'pg';
import {
  feedbackPageSize, type AssemblyFeedbackComment, type AssemblyFeedbackHistory, type AssemblyFeedbackOperation,
  type AssemblyFeedbackReady, type AssemblyFeedbackReceipt, type AssemblyProjectFeedback,
} from '../../../../packages/web-model/src/assembly-feedback-contract.js';
import { assignedRevisionScope, assignmentNotFound } from './cad-assembly-store.js';
import { WebError } from './types.js';

type Scope = { sql: string; values: string[] };
type AssignmentRow = {
  assignment_id: string; project_id: string; revision_id: string; organization_id: string; assembler_id: string; author_email: string;
};
type FeedbackRow = AssignmentRow & {
  operation_id: string; payload_hash: string; kind: AssemblyFeedbackOperation['kind']; created_at: Date;
};

function assemblerScope(sessionHash: string, assignmentId: string, revisionId: string): Scope {
  const { join, where, values } = assignedRevisionScope(sessionHash, assignmentId, revisionId);
  return {
    sql: `SELECT assignment.id AS assignment_id, r.project_id, r.id AS revision_id,
       assignment.organization_id, assignment.assembler_id, assembler.email AS author_email
       FROM cad_revisions r ${join} WHERE ${where}`,
    values,
  };
}

const ownedRevision = `
  SELECT r.project_id, r.id AS revision_id, $1::uuid AS organization_id
  FROM cad_revisions r
  JOIN cad_projects project ON project.id=r.project_id AND project.kind='import'
    AND project.owner_key=('organization:' || ($1::uuid)::text)
  JOIN cad_import_jobs model ON model.project_id=r.project_id AND model.id=r.import_job_id AND model.status='ready'
  WHERE r.project_id=$2 AND r.id=$3 AND r.kind='import'
`;

const stampJson = (alias: string) => `jsonb_build_object(
  'operationId', ${alias}.operation_id, 'createdAt', ${alias}.created_at,
  'author', jsonb_build_object('id', ${alias}.assembler_id, 'email', ${alias}.author_email)
)`;

function normalizeDate<T extends { createdAt: string }>(record: T): T {
  return { ...record, createdAt: new Date(record.createdAt).toISOString() };
}

function page<T extends { cursor: string }>(rows: T[]) {
  const entries = rows.slice(0, feedbackPageSize);
  return { entries, nextBefore: rows.length > feedbackPageSize ? entries.at(-1)!.cursor : null };
}

export class CadAssemblyFeedbackStore {
  constructor(private readonly pool: Pool) {}

  async forAssembler(sessionHash: string, assignmentId: string, revisionId: string, before: string | null) {
    return this.history(assemblerScope(sessionHash, assignmentId, revisionId), before);
  }

  async forMaster(organizationId: string, projectId: string, assignmentId: string, revisionId: string, before: string | null) {
    return this.history({
      sql: `SELECT assignment.id AS assignment_id, target.revision_id
        FROM (${ownedRevision}) target JOIN cad_assembly_assignments assignment
          ON assignment.project_id=target.project_id AND assignment.organization_id=target.organization_id
        WHERE assignment.id=$4 AND (assignment.revision_id=target.revision_id OR EXISTS (
          SELECT 1 FROM cad_assembly_feedback old
          WHERE old.assignment_id=assignment.id AND old.revision_id=target.revision_id
        ))`,
      values: [organizationId, projectId, revisionId, assignmentId],
    }, before);
  }

  async projectHistory(organizationId: string, projectId: string, revisionId: string, before: string | null): Promise<AssemblyProjectFeedback> {
    type Entry = AssemblyProjectFeedback['assignments'][number] & { cursor: string };
    const { rows } = await this.pool.query<{ revision_id: string; assignments: Entry[] }>(`
      WITH target AS (${ownedRevision}), grouped AS (
        SELECT op.assignment_id, max(op.position) AS position, bool_or(op.kind='ready') AS ready,
               count(*) FILTER (WHERE op.kind='comment') AS comment_count
        FROM target JOIN cad_assembly_feedback op ON op.project_id=target.project_id
          AND op.revision_id=target.revision_id AND op.organization_id=target.organization_id
        GROUP BY op.assignment_id
      ), selected AS (
        SELECT grouped.assignment_id AS "assignmentId", grouped.position, grouped.position::text AS cursor,
          grouped.ready, grouped.comment_count AS "commentCount",
          jsonb_build_object('id', latest.assembler_id, 'email', latest.author_email) AS author
        FROM grouped JOIN cad_assembly_feedback latest ON latest.position=grouped.position
        WHERE ($4::bigint IS NULL OR grouped.position < $4)
        ORDER BY grouped.position DESC LIMIT $5
      )
      SELECT target.revision_id, COALESCE((
        SELECT jsonb_agg(to_jsonb(selected) - 'position' ORDER BY selected.position DESC) FROM selected
      ), '[]'::jsonb) AS assignments FROM target
    `, [organizationId, projectId, revisionId, before, feedbackPageSize + 1]);
    if (!rows[0]) throw assignmentNotFound();
    const { entries, nextBefore } = page(rows[0].assignments);
    return { revisionId: rows[0].revision_id, assignments: entries.map(({ cursor, ...item }) => item), nextBefore };
  }

  async submit(sessionHash: string, assignmentId: string, revisionId: string, operation: AssemblyFeedbackOperation,
    payloadHash: string): Promise<AssemblyFeedbackReceipt> {
    const { sql, values } = assemblerScope(sessionHash, assignmentId, revisionId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Переназначение и отзыв меняют эту же строку. Запись проходит только для действующей редакции.
      const { rows: target } = await client.query<AssignmentRow>(sql + ' FOR UPDATE OF assignment', values);
      const assignment = target[0];
      if (!assignment) throw assignmentNotFound();
      const { rows: inserted } = await client.query<FeedbackRow>(`
        INSERT INTO cad_assembly_feedback (assignment_id, project_id, revision_id, organization_id, assembler_id,
                                           author_email, operation_id, payload_hash, kind, text)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (assembler_id,operation_id) DO NOTHING
        RETURNING *
      `, [assignment.assignment_id, assignment.project_id, assignment.revision_id, assignment.organization_id,
        assignment.assembler_id, assignment.author_email, operation.operationId, payloadHash, operation.kind,
        operation.kind === 'comment' ? operation.text : null]);
      let accepted = inserted[0];
      if (!accepted) {
        const { rows: previous } = await client.query<FeedbackRow>(`
          SELECT * FROM cad_assembly_feedback WHERE assembler_id=$1 AND operation_id=$2
        `, [assignment.assembler_id, operation.operationId]);
        accepted = previous[0];
        if (!accepted || accepted.payload_hash !== payloadHash || accepted.kind !== operation.kind ||
            accepted.assignment_id !== assignmentId || accepted.revision_id !== revisionId) {
          throw new WebError(409, 'Это действие уже использовано для другой записи.');
        }
      }
      await client.query('COMMIT');
      return { operationId: accepted.operation_id, kind: accepted.kind, assignmentId: accepted.assignment_id,
        revisionId: accepted.revision_id, createdAt: accepted.created_at.toISOString() };
    } catch (failure) {
      await client.query('ROLLBACK');
      throw failure;
    } finally {
      client.release();
    }
  }

  private async history({ sql, values }: Scope, before: string | null): Promise<AssemblyFeedbackHistory> {
    const beforeParam = `$${values.length + 1}`;
    const limitParam = `$${values.length + 2}`;
    type HistoryRow = {
      assignment_id: string; revision_id: string; ready: AssemblyFeedbackReady | null;
      comments: (AssemblyFeedbackComment & { cursor: string })[];
    };
    const { rows } = await this.pool.query<HistoryRow>(`
      WITH target AS (${sql})
      SELECT target.assignment_id, target.revision_id, (
        SELECT ${stampJson('op')} FROM cad_assembly_feedback op
        WHERE op.assignment_id=target.assignment_id AND op.revision_id=target.revision_id AND op.kind='ready'
        ORDER BY op.position LIMIT 1
      ) AS ready, COALESCE((
        SELECT jsonb_agg(${stampJson('note')} || jsonb_build_object('text', note.text, 'cursor', note.position::text)
                         ORDER BY note.position DESC)
        FROM (SELECT * FROM cad_assembly_feedback op
          WHERE op.assignment_id=target.assignment_id AND op.revision_id=target.revision_id AND op.kind='comment'
            AND (${beforeParam}::bigint IS NULL OR op.position < ${beforeParam})
          ORDER BY op.position DESC LIMIT ${limitParam}
        ) note
      ), '[]'::jsonb) AS comments
      FROM target
    `, [...values, before, feedbackPageSize + 1]);
    const row = rows[0];
    if (!row) throw assignmentNotFound();
    const { entries, nextBefore } = page(row.comments);
    return { assignmentId: row.assignment_id, revisionId: row.revision_id, nextBefore,
      ready: row.ready && normalizeDate(row.ready),
      comments: entries.reverse().map(({ cursor, ...item }) => normalizeDate(item)),
    };
  }
}
