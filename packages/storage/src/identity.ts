/* IdentityService + SessionService: рабочие места, bearer-токены, сессии.
 * Токен — 256-битный секрет, показывается один раз, хранится sha256-digest.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export function tokenDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface AuthContext {
  workspaceId: string;
  workstationId: string;
  tokenId: string;
}

export class IdentityRepo {
  constructor(private pool: Pool) {}

  async createWorkspace(name: string): Promise<string> {
    const r = await this.pool.query(
      'INSERT INTO workspaces (name) VALUES ($1) RETURNING id', [name]);
    return r.rows[0].id;
  }

  async createWorkstation(workspaceId: string, name: string): Promise<{ workstationId: string; token: string }> {
    const token = randomBytes(32).toString('base64url');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const ws = await client.query(
        'INSERT INTO workstations (workspace_id, name) VALUES ($1,$2) RETURNING id',
        [workspaceId, name]);
      await client.query(
        'INSERT INTO workstation_tokens (workstation_id, token_digest) VALUES ($1,$2)',
        [ws.rows[0].id, tokenDigest(token)]);
      await client.query('COMMIT');
      return { workstationId: ws.rows[0].id, token };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async rotateToken(workstationId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE workstation_tokens SET revoked_at=now() WHERE workstation_id=$1 AND revoked_at IS NULL', [workstationId]);
      await client.query('INSERT INTO workstation_tokens (workstation_id, token_digest) VALUES ($1,$2)', [workstationId, tokenDigest(token)]);
      await client.query('COMMIT');
      return token;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async authByToken(token: string): Promise<AuthContext | null> {
    const r = await this.pool.query(
      `SELECT t.id AS token_id, w.id AS workstation_id, w.workspace_id
       FROM workstation_tokens t
       JOIN workstations w ON w.id = t.workstation_id
       WHERE t.token_digest = $1 AND t.revoked_at IS NULL`,
      [tokenDigest(token)]);
    if (!r.rowCount) return null;
    const row = r.rows[0];
    return { workspaceId: row.workspace_id, workstationId: row.workstation_id, tokenId: row.token_id };
  }
}

export class SessionRepo {
  constructor(private pool: Pool) {}

  /** Идемпотентно по (workstation, agentInstanceId). Возвращает sessionId. */
  async ensure(workstationId: string, agentInstanceId: string): Promise<{ sessionId: string; created: boolean }> {
    const r = await this.pool.query(
      `INSERT INTO agent_sessions (workstation_id, agent_instance_id)
       VALUES ($1,$2)
       ON CONFLICT (workstation_id, agent_instance_id) DO UPDATE SET last_seen = now()
       RETURNING id, (xmax = 0) AS inserted`,
      [workstationId, agentInstanceId]);
    return { sessionId: r.rows[0].id, created: r.rows[0].inserted };
  }

  async end(sessionId: string): Promise<void> {
    // Повтор безопасен: закрываем неактивной (по ТЗ end идемпотентен).
    await this.pool.query(
      `UPDATE agent_sessions SET last_seen = now() - interval '1 hour' WHERE id=$1`, [sessionId]);
  }

  async touch(sessionId: string): Promise<void> {
    await this.pool.query('UPDATE agent_sessions SET last_seen=now() WHERE id=$1', [sessionId]);
  }

  async byId(sessionId: string) {
    const r = await this.pool.query('SELECT * FROM agent_sessions WHERE id=$1', [sessionId]);
    return r.rows[0] ?? null;
  }

  /** Активная сессия workstation — сервер восстанавливает её по токену (v5). */
  async activeForWorkstation(workstationId: string) {
    const r = await this.pool.query(
      `SELECT * FROM agent_sessions
       WHERE workstation_id=$1 AND last_seen > now() - interval '10 minutes'
       ORDER BY last_seen DESC LIMIT 1`, [workstationId]);
    return r.rows[0] ?? null;
  }
}
