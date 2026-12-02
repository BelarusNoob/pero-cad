import type { Pool } from 'pg';
import type { PlannerAiRendition, PlannerAiSource, PlannerAiSourceKind, PlannerAiSourceMime, PlannerAiSourceRef,
  PlannerSourceLabel } from '../../../../packages/web-model/src/planner-ai-source-types.js';
import { digest } from './storage.js';
import { WebError } from './types.js';

type SourceRow = {
  id: string; kind: PlannerAiSourceKind; name: string; mime_type: PlannerAiSourceMime;
  byte_length: number; sha256: string; page_count: number;
};
type RenditionRow = { id: string; source_id: string; page: number; sha256: string; width_px: number; height_px: number };
type RenderedRow = RenditionRow & { png: Buffer; labels: PlannerSourceLabel[]; kind: PlannerAiSourceKind; source_sha256: string };
type ReadPage = { page: number; png: Buffer; widthPx: number; heightPx: number; labels: PlannerSourceLabel[] };

const sourceColumns = 'id, kind, name, mime_type, byte_length, sha256, page_count';
const renditionColumns = 'id, source_id, page, sha256, width_px, height_px';
const resourcePath = (projectId: string) => `/api/web/cad/planner/projects/${encodeURIComponent(projectId)}/sources`;

function sourceView(projectId: string, row: SourceRow): PlannerAiSource {
  return { id: row.id, kind: row.kind, name: row.name, mimeType: row.mime_type, byteLength: row.byte_length, sha256: row.sha256,
    pageCount: row.page_count, originalUrl: `${resourcePath(projectId)}/${row.id}/original` };
}

function renditionView(projectId: string, row: RenditionRow): PlannerAiRendition {
  return { id: row.id, sourceId: row.source_id, page: row.page, widthPx: row.width_px, heightPx: row.height_px,
    sha256: row.sha256, previewUrl: `${resourcePath(projectId)}/${row.source_id}/renditions/${row.id}` };
}

export class CadPlannerSources {
  constructor(private readonly pool: Pool) {}

  async requireProject(owner: string, projectId: string) {
    const result = await this.pool.query(`SELECT id FROM cad_projects WHERE owner_key=$1 AND id=$2 AND kind='planner'`, [owner, projectId]);
    if (!result.rows.length) throw new WebError(404, 'Проект не найден.');
  }

  async add(owner: string, projectId: string, description: { name: string; kind: PlannerAiSourceKind;
    mimeType: PlannerAiSourceMime; pageCount: number }, bytes: Buffer) {
    const sha = digest(bytes);
    const { rows } = await this.pool.query<SourceRow>(`
      INSERT INTO cad_planner_sources (project_id, kind, name, mime_type, sha256, page_count, byte_length, bytes)
      SELECT id, $3, $4, $5, $6, $7, $8, $9 FROM cad_projects WHERE owner_key=$1 AND id=$2 AND kind='planner'
      ON CONFLICT (project_id, kind, sha256) DO NOTHING RETURNING ${sourceColumns}
    `, [owner, projectId, description.kind, description.name, description.mimeType, sha, description.pageCount, bytes.length, bytes]);
    if (rows[0]) return sourceView(projectId, rows[0]);
    const old = await this.pool.query<SourceRow>(`
      SELECT s.* FROM cad_planner_sources s JOIN cad_projects p ON p.id=s.project_id
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='planner' AND s.kind=$3 AND s.sha256=$4
    `, [owner, projectId, description.kind, sha]);
    if (!old.rows[0]) throw new WebError(404, 'Проект не найден.');
    return sourceView(projectId, old.rows[0]);
  }

  async list(owner: string, projectId: string) {
    await this.requireProject(owner, projectId);
    const { rows } = await this.pool.query<SourceRow>(`
      SELECT s.id,s.kind,s.name,s.mime_type,s.byte_length,s.sha256,s.page_count
      FROM cad_planner_sources s JOIN cad_projects p ON p.id=s.project_id
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='planner' ORDER BY s.created_at DESC,s.id
    `, [owner, projectId]);
    return rows.map(row => sourceView(projectId, row));
  }

  async original(owner: string, projectId: string, sourceId: string) {
    const { rows } = await this.pool.query<SourceRow & { bytes: Buffer }>(`
      SELECT s.* FROM cad_planner_sources s JOIN cad_projects p ON p.id=s.project_id
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='planner' AND s.id=$3
    `, [owner, projectId, sourceId]);
    if (!rows[0]) throw new WebError(404, 'Исходник не найден.');
    return { source: sourceView(projectId, rows[0]), bytes: rows[0].bytes };
  }

  async renditionForPage(owner: string, projectId: string, sourceId: string, page: number) {
    const { rows } = await this.pool.query<RenditionRow>(`
      SELECT r.id,r.source_id,r.page,r.sha256,r.width_px,r.height_px
      FROM cad_planner_renditions r JOIN cad_planner_sources s ON s.id=r.source_id JOIN cad_projects p ON p.id=s.project_id
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='planner' AND s.id=$3 AND r.page=$4
    `, [owner, projectId, sourceId, page]);
    return rows[0] && renditionView(projectId, rows[0]);
  }

  async rememberPage(owner: string, projectId: string, sourceId: string, output: ReadPage) {
    const { rows } = await this.pool.query<RenditionRow>(`
      INSERT INTO cad_planner_renditions (source_id,page,sha256,width_px,height_px,png,labels)
      SELECT s.id,$4,$5,$6,$7,$8,$9::jsonb FROM cad_planner_sources s JOIN cad_projects p ON p.id=s.project_id
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='planner' AND s.id=$3 AND s.page_count >= $4
      ON CONFLICT (source_id,page) DO NOTHING RETURNING ${renditionColumns}
    `, [owner, projectId, sourceId, output.page, digest(output.png), output.widthPx, output.heightPx, output.png, JSON.stringify(output.labels)]);
    if (rows[0]) return renditionView(projectId, rows[0]);
    const old = await this.renditionForPage(owner, projectId, sourceId, output.page);
    if (!old) throw new WebError(404, 'Страница не найдена.');
    return old;
  }

  async rendered(owner: string, projectId: string, renditionId: string) {
    const { rows } = await this.pool.query<RenderedRow>(`
      SELECT r.*,s.kind,s.sha256 AS source_sha256 FROM cad_planner_renditions r
      JOIN cad_planner_sources s ON s.id=r.source_id JOIN cad_projects p ON p.id=s.project_id
      WHERE p.owner_key=$1 AND p.id=$2 AND p.kind='planner' AND r.id=$3
    `, [owner, projectId, renditionId]);
    const row = rows[0];
    if (!row) throw new WebError(404, 'Подготовленная страница не найдена.');
    const receipt: PlannerAiSourceRef = { sourceId: row.source_id, renditionId: row.id, kind: row.kind, page: row.page,
      sourceSha256: row.source_sha256 };
    return { receipt, rendition: renditionView(projectId, row), png: row.png, labels: row.labels };
  }
}
