import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';

type Original = { projectId:string; turnId:string; generation:number };
type Verification = { expected:Record<string,unknown>; visibleProof?:Record<string,unknown>; signedDimensions?:unknown; sourceHashes:string[] };
type Permit = Original & Verification & { version:1; image:string; expiresAt:string; ownerSha256:string; requestHash:string };

async function readPermit() {
  const file=process.env.PERO_CAD_RELEASE_RETRY_FILE, image=process.env.PERO_CAD_RELEASE_IMAGE;
  if(!file || !image || !/@sha256:[0-9a-f]{64}$/u.test(image))return;
  try {
    const bytes=await readFile(file);
    const permit=JSON.parse(bytes.toString('utf8')) as Permit;
    const hex=/^[0-9a-f]{64}$/u;
    if(permit?.version===1 && permit.image===image && hex.test(permit.requestHash) && hex.test(permit.ownerSha256) &&
      Array.isArray(permit.sourceHashes) && permit.sourceHashes.every(hash=>typeof hash==='string'&&hex.test(hash)) &&
      Array.isArray(permit.expected?.rules) && permit.expected.rules.length)
      return {permit, digest:createHash('sha256').update(bytes).digest('hex')};
  } catch { return; }
}

/** A deployment operator may identify one failed original for its authenticated owner to verify. */
export async function permitsReleaseRetry(client:PoolClient, owner:string, target:Original):Promise<string|undefined> {
  const loaded=await readPermit();
  if(!loaded)return;
  const {permit}=loaded;
  const now=Date.now(), expiry=Date.parse(permit?.expiresAt);
  if(permit.projectId!==target.projectId || permit.turnId!==target.turnId ||
    permit.generation!==target.generation || !Number.isFinite(expiry) || expiry<=now || expiry-now>3_600_000 ||
    permit.ownerSha256!==createHash('sha256').update(owner).digest('hex'))return;
  const result=await client.query(
    `SELECT 1 FROM web_turns t JOIN web_projects p ON p.id=t.project_id
      WHERE t.id=$1 AND p.id=$2 AND p.owner_key=$3 AND t.request_hash=$4 AND t.request->>'kind'='chat'
        AND (SELECT COALESCE(jsonb_agg(encode(sha256(a.bytes),'hex') ORDER BY a.position),'[]'::jsonb)
             FROM web_attachments a WHERE a.turn_id=t.id)=$6::jsonb
        AND ((COALESCE((t.request->>'retryGeneration')::integer,0)=$5::integer AND t.status='failed'
              AND NOT EXISTS (SELECT 1 FROM web_revisions r WHERE r.project_id=p.id))
          OR COALESCE((t.request->>'retryGeneration')::integer,0)=$5::integer+1)`,
    [target.turnId,target.projectId,owner,permit.requestHash,target.generation,JSON.stringify(permit.sourceHashes)]);
  // retry() retains the normal project lock, ownership check and generation-based idempotency.
  return result.rowCount===1 ? loaded.digest : undefined;
}

/** Once admitted, the original keeps the same verification across a worker restart. */
export async function loadReleaseVerification(job:{id:string;project_id:string;request:{retryGeneration?:number}}, digest:string):Promise<Verification> {
  const entry=await readPermit();
  if(!entry || entry.digest!==digest || entry.permit.turnId!==job.id || entry.permit.projectId!==job.project_id ||
    entry.permit.generation+1!==job.request.retryGeneration)throw Error('Не удалось подтвердить проверку исходной редакции для этого выпуска.');
  return entry.permit;
}
