import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { loadCadScene, type CadObjects } from './cad-objects.js';

type Candidate = { id: string };
type RevisionFiles = { scene: Buffer | null; glb: Buffer | null; scene_hash: string | null; glb_hash: string | null };

const sourceCandidate = "source IS NOT NULL AND status IN ('queued','ready')";
const revisionCandidate = "kind='import' AND (scene IS NOT NULL OR glb IS NOT NULL)";

async function verifiedObject(objects: CadObjects, kind: 'source' | 'scene' | 'glb', inline: Buffer | null,
  existingDigest: string | null = null): Promise<string> {
  const digest = inline === null ? existingDigest : createHash('sha256').update(inline).digest('hex');
  if (!digest) throw new Error('В строке отсутствуют данные объекта CAD.');
  if (inline !== null && await objects.put(inline) !== digest) {
    throw new Error('Контрольная сумма записанного объекта CAD не совпадает с исходной.');
  }
  if (kind === 'scene') await loadCadScene(objects, null, digest);
  else await objects.read(digest);
  return digest;
}

async function moveSource(client: PoolClient, objects: CadObjects, id: string): Promise<boolean> {
  const { rows } = await client.query<{ source: Buffer }>(`
    SELECT source FROM cad_import_jobs WHERE id=$1 AND ${sourceCandidate} FOR UPDATE SKIP LOCKED
  `, [id]);
  if (!rows[0]) return false;
  const digest = await verifiedObject(objects, 'source', rows[0].source);
  await client.query('UPDATE cad_import_jobs SET source=NULL, source_object_sha256=$2 WHERE id=$1', [id, digest]);
  return true;
}

async function moveRevision(client: PoolClient, objects: CadObjects, id: string): Promise<boolean> {
  // Текст JSONB из PostgreSQL сохраняет точность чисел без разбора в JavaScript.
  const { rows } = await client.query<RevisionFiles>(`
    SELECT convert_to(scene::text,'UTF8') AS scene, glb, scene_object_sha256 AS scene_hash, glb_object_sha256 AS glb_hash
    FROM cad_revisions WHERE id=$1 AND ${revisionCandidate} FOR UPDATE SKIP LOCKED
  `, [id]);
  const row = rows[0];
  if (!row) return false;
  const scene = await verifiedObject(objects, 'scene', row.scene, row.scene_hash);
  const glb = await verifiedObject(objects, 'glb', row.glb, row.glb_hash);
  await client.query(`
    UPDATE cad_revisions SET scene=NULL, glb=NULL, scene_object_sha256=$2, glb_object_sha256=$3 WHERE id=$1
  `, [id, scene, glb]);
  return true;
}

async function moveBatch(pool: Pool, objects: CadObjects, candidates: readonly Candidate[], label: string,
  move: (client: PoolClient, objects: CadObjects, id: string) => Promise<boolean>): Promise<number> {
  let processed = 0;
  for (const { id } of candidates) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const moved = await move(client, objects, id);
      await client.query('COMMIT');
      if (moved) processed++;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      // Общий или уже записанный объект может использовать другая строка. Оставляем его для повтора.
      throw new Error(`Не удалось перенести ${label} ${id}. Повторите пакет после устранения причины.`, { cause: error });
    } finally {
      client.release();
    }
  }
  return processed;
}

export async function migrateCadObjects(pool: Pool, objects: CadObjects, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Размер пакета должен быть положительным целым числом.');
  const sourceIds = await pool.query<Candidate>(`
    SELECT id FROM cad_import_jobs WHERE ${sourceCandidate} ORDER BY position, id LIMIT $1
  `, [limit]);
  const sources = await moveBatch(pool, objects, sourceIds.rows, 'исходник', moveSource);
  const revisionIds = await pool.query<Candidate>(`
    SELECT id FROM cad_revisions WHERE ${revisionCandidate} ORDER BY project_id, number LIMIT $1
  `, [limit]);
  const revisions = await moveBatch(pool, objects, revisionIds.rows, 'редакцию', moveRevision);

  const { rows } = await pool.query<{ remainingSources: number; remainingRevisions: number }>(`
    SELECT (SELECT count(*)::integer FROM cad_import_jobs WHERE source IS NOT NULL) AS "remainingSources",
           (SELECT count(*)::integer FROM cad_revisions WHERE ${revisionCandidate}) AS "remainingRevisions"
  `);
  return { sources, revisions, ...rows[0] };
}
