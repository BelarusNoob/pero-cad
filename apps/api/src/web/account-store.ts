import type { Pool } from 'pg';

export type MasterAccount = {
  id: string;
  role: 'master';
  organization: { id: string; name: string };
};

type CredentialsRow = {
  id: string;
  role: MasterAccount['role'];
  organization_id: string;
  organization_name: string;
  password_hash: string;
};

export class AccountStore {
  constructor(private readonly pool: Pool) {}

  async requestRegistration(email: string, organizationName: string, tokenHash: string): Promise<boolean> {
    const result = await this.pool.query(`
      INSERT INTO web_account_registrations (email, organization_name, token_hash, requested_at, expires_at)
      SELECT $1,$2,$3,now(),now()+interval '30 minutes'
      WHERE NOT EXISTS (SELECT 1 FROM web_accounts WHERE email=$1)
      ON CONFLICT (email) DO UPDATE SET organization_name=excluded.organization_name, token_hash=excluded.token_hash,
        requested_at=excluded.requested_at, expires_at=excluded.expires_at
      WHERE web_account_registrations.requested_at <= now()-interval '1 minute'
      RETURNING email`, [email, organizationName, tokenHash]);
    return result.rowCount === 1;
  }

  async hasPendingRegistration(tokenHash: string): Promise<boolean> {
    const result = await this.pool.query(`
      SELECT 1 FROM web_account_registrations WHERE token_hash=$1 AND expires_at>now()`, [tokenHash]);
    return result.rowCount === 1;
  }

  async confirmRegistration(tokenHash: string, passwordHash: string): Promise<boolean> {
    try {
      const result = await this.pool.query(`
        WITH confirmed AS (
          DELETE FROM web_account_registrations WHERE token_hash=$1 AND expires_at>now()
          RETURNING email, organization_name
        ), organization AS (
          INSERT INTO web_organizations (name) SELECT organization_name FROM confirmed RETURNING id
        )
        INSERT INTO web_accounts (organization_id, email, password_hash)
        SELECT organization.id,confirmed.email,$2 FROM organization CROSS JOIN confirmed
        RETURNING id`, [tokenHash, passwordHash]);
      return result.rowCount === 1;
    } catch (error) {
      const failure = error as { code?: string; constraint?: string };
      if (failure.code === '23505' && failure.constraint === 'web_accounts_email_key') return false;
      throw error;
    }
  }

  async credentials(email: string): Promise<{ account: MasterAccount; passwordHash: string } | null> {
    const { rows } = await this.pool.query<CredentialsRow>(`
      SELECT a.id,a.role,a.organization_id,o.name AS organization_name,a.password_hash
      FROM web_accounts a JOIN web_organizations o ON o.id=a.organization_id WHERE a.email=$1`, [email]);
    const row = rows[0];
    return row ? {
      account: { id: row.id, role: row.role, organization: { id: row.organization_id, name: row.organization_name } },
      passwordHash: row.password_hash,
    } : null;
  }

  async pruneExpiredRegistrations(): Promise<void> {
    await this.pool.query('DELETE FROM web_account_registrations WHERE expires_at<=now()');
  }
}
