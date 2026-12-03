import type { Pool, PoolClient } from 'pg';
import type { AssemblyPushOptions, PushSubscription } from './cad-assembly-push-transport.js';
import { WebError } from './types.js';

type Candidate = {
  id: string; subscription_id: string; assignment_id: string; revision_id: string; assigned_at: string;
  session_hash: string; account_id: string;
};
type SubscriptionRow = { endpoint: string; p256dh: string; auth_key: string };

const payload = JSON.stringify({ type: 'assembly-assignment' });
const maxAttempts = 8;

async function activeRecipient(client: PoolClient, job: Candidate, applicationServerKey: string): Promise<PushSubscription | null> {
  // Сохраняем порядок блокировок от учётной записи к устройству. Выход и отзыв могут дождаться текущей короткой отправки.
  const account = await client.query<{ organization_id: string }>(`
    SELECT organization_id FROM web_accounts WHERE id=$1 AND role='assembler' AND NOT must_change_password FOR SHARE
  `, [job.account_id]);
  if (!account.rows[0]) return null;
  const session = await client.query(`
    SELECT token_hash FROM web_sessions WHERE token_hash=$1 AND account_id=$2 AND expires_at>clock_timestamp() FOR SHARE
  `, [job.session_hash, job.account_id]);
  if (!session.rowCount) return null;
  const { rows } = await client.query<SubscriptionRow>(`
    SELECT endpoint,p256dh,auth_key FROM cad_assembly_push_subscriptions
    WHERE id=$1 AND session_hash=$2 AND application_server_key=$3 AND (expires_at IS NULL OR expires_at>clock_timestamp())
    FOR NO KEY UPDATE
  `, [job.subscription_id, job.session_hash, applicationServerKey]);
  if (!rows[0]) return null;
  const assignment = await client.query(`
    SELECT id FROM cad_assembly_assignments
    WHERE id=$1 AND revision_id=$2 AND assigned_at=$3::timestamptz AND assembler_id=$4 AND organization_id=$5 AND revoked_at IS NULL
    FOR SHARE
  `, [job.assignment_id, job.revision_id, job.assigned_at, job.account_id, account.rows[0].organization_id]);
  if (!assignment.rowCount) return null;
  return { endpoint: rows[0].endpoint, keys: { p256dh: rows[0].p256dh, auth: rows[0].auth_key } };
}

export class CadAssemblyPushStore {
  constructor(private readonly pool: Pool) {}

  async subscribe(sessionHash: string, applicationServerKey: string, sub: PushSubscription, expiresAt: Date | null) {
    try {
      const { rows } = await this.pool.query<{ id: string }>(`
        INSERT INTO cad_assembly_push_subscriptions (session_hash,endpoint,p256dh,auth_key,application_server_key,expires_at)
        SELECT session.token_hash,$2,$3,$4,$5,$6 FROM web_sessions session
        JOIN web_accounts assembler ON assembler.id=session.account_id AND assembler.role='assembler' AND NOT assembler.must_change_password
        WHERE session.token_hash=$1 AND session.expires_at>clock_timestamp()
        ON CONFLICT (session_hash) DO UPDATE
          SET endpoint=EXCLUDED.endpoint, p256dh=EXCLUDED.p256dh, auth_key=EXCLUDED.auth_key,
              application_server_key=EXCLUDED.application_server_key, expires_at=EXCLUDED.expires_at
        RETURNING id
      `, [sessionHash, sub.endpoint, sub.keys.p256dh, sub.keys.auth, applicationServerKey, expiresAt]);
      if (!rows[0]) throw new WebError(401, 'Войдите в PERO CAD.');
      return rows[0];
    } catch (failure) {
      const error = failure as { code?: string; constraint?: string } | null;
      if (error?.code === '23505' && error.constraint === 'cad_assembly_push_subscriptions_endpoint_key') {
        throw new WebError(409, 'Подписка уже связана с другим входом. Перевключите уведомления в браузере.');
      }
      throw failure;
    }
  }

  async unsubscribe(sessionHash: string, id: string) {
    await this.pool.query('DELETE FROM cad_assembly_push_subscriptions WHERE id=$1 AND session_hash=$2', [id, sessionHash]);
  }

  async device(sessionHash: string, id: string, applicationServerKey: string) {
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM cad_assembly_push_subscriptions
      WHERE session_hash=$1 AND id=$2 AND application_server_key=$3 AND (expires_at IS NULL OR expires_at>clock_timestamp())
    `, [sessionHash, id, applicationServerKey]);
    return rows[0];
  }

  async removeExpired() {
    await this.pool.query(`
      DELETE FROM cad_assembly_push_subscriptions subscription
      WHERE subscription.expires_at<=clock_timestamp() OR NOT EXISTS (
        SELECT 1 FROM web_sessions session
        JOIN web_accounts assembler ON assembler.id=session.account_id AND assembler.role='assembler' AND NOT assembler.must_change_password
        WHERE session.token_hash=subscription.session_hash AND session.expires_at>clock_timestamp()
      )
    `);
  }

  async deliverNext({ applicationServerKey, send }: AssemblyPushOptions) {
    const { rows } = await this.pool.query<Candidate>(`
      SELECT delivery.id, delivery.subscription_id, delivery.assignment_id, delivery.revision_id,
             delivery.assigned_at::text AS assigned_at, subscription.session_hash, session.account_id
      FROM cad_assembly_push_deliveries delivery
      JOIN cad_assembly_push_subscriptions subscription ON subscription.id=delivery.subscription_id
      JOIN web_sessions session ON session.token_hash=subscription.session_hash
      WHERE delivery.available_at<=clock_timestamp()
      ORDER BY delivery.available_at, delivery.id LIMIT 1
    `);
    const candidate = rows[0];
    if (!candidate) return false;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const sub = await activeRecipient(client, candidate, applicationServerKey);
      if (sub) await this.sendCurrent(client, candidate, sub, send);
      else await client.query('DELETE FROM cad_assembly_push_deliveries WHERE id=$1', [candidate.id]);
      await client.query('COMMIT');
      return true;
    } catch (failure) {
      await client.query('ROLLBACK');
      throw failure;
    } finally {
      client.release();
    }
  }

  private async sendCurrent(client: PoolClient, candidate: Candidate, sub: PushSubscription, send: AssemblyPushOptions['send']) {
    const { rows } = await client.query<{ attempts: number; ttl: number }>(`
      SELECT delivery.attempts,
        least(300, floor(extract(epoch FROM least(session.expires_at, subscription.expires_at) - clock_timestamp())))::int AS ttl
      FROM cad_assembly_push_deliveries delivery
      JOIN cad_assembly_push_subscriptions subscription ON subscription.id=delivery.subscription_id
      JOIN web_sessions session ON session.token_hash=subscription.session_hash
      WHERE delivery.id=$1 AND delivery.available_at<=clock_timestamp()
      FOR UPDATE OF delivery SKIP LOCKED
    `, [candidate.id]);
    const job = rows[0];
    if (!job) return;
    if (job.ttl > 0) {
      const result = await send(sub, payload, job.ttl).catch(() => ({ status: 503, retryAfterMs: undefined }));
      if (result.status === 404 || result.status === 410) {
        await client.query('DELETE FROM cad_assembly_push_subscriptions WHERE id=$1', [candidate.subscription_id]);
        return;
      }
      const attempt = job.attempts + 1;
      if (attempt < maxAttempts && (result.status === 429 || (result.status >= 500 && result.status < 600))) {
        const delay = Math.max(10_000 * 2 ** (attempt - 1), Math.min(result.retryAfterMs ?? 0, 86_400_000));
        await client.query(`
          UPDATE cad_assembly_push_deliveries SET attempts=$2, available_at=clock_timestamp()+make_interval(secs => $3)
          WHERE id=$1
        `, [candidate.id, attempt, delay / 1000]);
        return;
      }
    }
    await client.query('DELETE FROM cad_assembly_push_deliveries WHERE id=$1', [candidate.id]);
  }
}
