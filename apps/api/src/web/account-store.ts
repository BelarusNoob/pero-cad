import type { Pool, PoolClient, QueryResult } from 'pg';

export type WebAccount = {
  id: string;
  role: 'master' | 'assembler';
  organization: { id: string; name: string };
  mustChangePassword: boolean;
  passwordVersion: number;
};

type CredentialsRow = {
  id: string;
  role: WebAccount['role'];
  organization_id: string;
  organization_name: string;
  must_change_password: boolean;
  password_version: number;
  password_hash: string;
};

type AssemblerRow = { id: string; email: string; must_change_password: boolean };
const assemblerView = (row: AssemblerRow) => ({ id: row.id, email: row.email, mustChangePassword: row.must_change_password });

export function accountOwnerKey(account: WebAccount): string {
  return account.role === 'master' ? `organization:${account.organization.id}` : `assembler:${account.id}`;
}

function duplicateEmail(error: unknown): boolean {
  const failure = error as { code?: string; constraint?: string } | null;
  return failure?.code === '23505' && failure.constraint === 'web_accounts_email_key';
}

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
        INSERT INTO web_accounts (organization_id, email, password_hash, email_confirmed_at)
        SELECT organization.id,confirmed.email,$2,now() FROM organization CROSS JOIN confirmed
        RETURNING id`, [tokenHash, passwordHash]);
      return result.rowCount === 1;
    } catch (error) {
      if (duplicateEmail(error)) return false;
      throw error;
    }
  }

  async credentials(email: string): Promise<{ account: WebAccount; passwordHash: string } | null> {
    const { rows } = await this.pool.query<CredentialsRow>(`
      SELECT a.id,a.role,a.organization_id,o.name AS organization_name,a.password_hash,a.must_change_password,a.password_version
      FROM web_accounts a JOIN web_organizations o ON o.id=a.organization_id WHERE a.email=$1`, [email]);
    const row = rows[0];
    return row ? {
      account: {
        id: row.id, role: row.role, organization: { id: row.organization_id, name: row.organization_name },
        mustChangePassword: row.must_change_password, passwordVersion: row.password_version,
      },
      passwordHash: row.password_hash,
    } : null;
  }

  async listAssemblers(organizationId: string) {
    const { rows } = await this.pool.query<AssemblerRow>(`
      SELECT id,email,must_change_password FROM web_accounts
      WHERE organization_id=$1 AND role='assembler' ORDER BY email,id`, [organizationId]);
    return rows.map(assemblerView);
  }

  async addAssembler(organizationId: string, email: string, passwordHash: string) {
    try {
      const { rows } = await this.pool.query<AssemblerRow>(`
        INSERT INTO web_accounts (organization_id,email,password_hash,role,must_change_password)
        VALUES ($1,$2,$3,'assembler',true) RETURNING id,email,must_change_password`, [organizationId, email, passwordHash]);
      return assemblerView(rows[0]!);
    } catch (error) {
      if (duplicateEmail(error)) return null;
      throw error;
    }
  }

  async assemblerPassword(account: WebAccount) {
    const { rows } = await this.pool.query<{ password_hash: string }>(`
      SELECT password_hash FROM web_accounts WHERE id=$1 AND password_version=$2 AND role='assembler'`, [account.id, account.passwordVersion]);
    return rows[0]?.password_hash;
  }

  resetAssembler(organizationId: string, id: string, passwordHash: string) {
    return this.updateAssemblerPassword(client => client.query<AssemblerRow>(`
      UPDATE web_accounts SET password_hash=$3,must_change_password=true,password_version=password_version+1
      WHERE id=$1 AND organization_id=$2 AND role='assembler' RETURNING id,email,must_change_password`, [id, organizationId, passwordHash]));
  }

  changeAssemblerPassword(account: WebAccount, sessionHash: string, passwordHash: string) {
    return this.updateAssemblerPassword(async client => {
      const locked = await client.query(`
        SELECT 1 FROM web_accounts WHERE id=$1 AND password_version=$2 AND role='assembler' FOR UPDATE`, [account.id, account.passwordVersion]);
      if (!locked.rowCount) return null;
      const active = await client.query(`
        SELECT 1 FROM web_sessions WHERE token_hash=$1 AND account_id=$2 AND expires_at>now() FOR UPDATE`, [sessionHash, account.id]);
      if (!active.rowCount) return null;
      return client.query<AssemblerRow>(`
        UPDATE web_accounts SET password_hash=$2,must_change_password=false,password_version=password_version+1
        WHERE id=$1 RETURNING id,email,must_change_password`, [account.id, passwordHash]);
    });
  }

  private async updateAssemblerPassword(update: (client: PoolClient) => Promise<QueryResult<AssemblerRow> | null>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const row = (await update(client))?.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return null;
      }
      const revoked = await client.query<{ token_hash: string }>('DELETE FROM web_sessions WHERE account_id=$1 RETURNING token_hash', [row.id]);
      await client.query('COMMIT');
      return { assembler: assemblerView(row), revoked: revoked.rows.map(session => session.token_hash) };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async pruneExpiredRegistrations(): Promise<void> {
    await this.pool.query('DELETE FROM web_account_registrations WHERE expires_at<=now()');
  }
}
