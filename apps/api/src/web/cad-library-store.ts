import type { Pool, PoolClient } from 'pg';
import type { CadStore } from './cad-store.js';
import { WebError } from './types.js';

type FolderRow = { id: string; name: string; parent_id: string | null };
type LibraryFilter = { q?: string; folderId?: string | null };
type FolderChange = { name?: string; parentId?: string | null };
type ProjectChange = { folderId?: string | null; orderNumber?: string | null; priceByn?: string | null };

export function cadPriceByn(value: unknown): string | null {
  if (value === null) return null;
  const amount = typeof value === 'string' ? /^(\d{1,10})(?:[,.](\d{1,2}))?$/u.exec(value.trim()) : null;
  if (!amount) throw new WebError(400, 'Укажите сумму в BYN с точностью до двух знаков после запятой.');
  const whole = amount[1].replace(/^0+(?=\d)/u, '');
  return `${whole}.${(amount[2] ?? '').padEnd(2, '0')}`;
}

function folderView(row: FolderRow) {
  return { id: row.id, name: row.name, parentId: row.parent_id };
}

function folderNotFound() {
  return new WebError(404, 'Папка не найдена.');
}

function projectNotFound() {
  return new WebError(404, 'Проект не найден.');
}

export class CadLibraryStore {
  constructor(private readonly pool: Pool, private readonly cad: CadStore) {}

  async list(owner: string, filter: LibraryFilter) {
    return this.transaction(async client => {
      const { rows } = await client.query<FolderRow>(`
        SELECT id, name, parent_id FROM cad_library_folders WHERE owner_key=$1 ORDER BY lower(name), name, id
      `, [owner]);
      if (filter.folderId && !rows.some(row => row.id === filter.folderId)) throw folderNotFound();
      const projects = await this.cad.listLibrary(owner, filter, client);
      return { folders: rows.map(folderView), projects };
    }, true);
  }

  async createFolder(owner: string, name: string, parentId?: string | null) {
    return this.mutate(owner, async client => {
      if (parentId) await this.folder(client, owner, parentId);
      const { rows } = await client.query<FolderRow>(`
        INSERT INTO cad_library_folders (owner_key,name,parent_id) VALUES ($1,$2,$3)
        RETURNING id,name,parent_id
      `, [owner, name, parentId ?? null]);
      return folderView(rows[0]);
    });
  }

  async updateFolder(owner: string, id: string, change: FolderChange) {
    return this.mutate(owner, async client => {
      const current = await this.folder(client, owner, id);
      if (change.parentId && change.parentId !== current.parent_id) {
        await this.folder(client, owner, change.parentId);
        const cycle = await client.query(`
          WITH RECURSIVE descendants (id) AS (
            SELECT $2::uuid
            UNION
            SELECT child.id FROM cad_library_folders child JOIN descendants d ON child.parent_id=d.id
            WHERE child.owner_key=$1
          )
          SELECT 1 FROM descendants WHERE id=$3
        `, [owner, id, change.parentId]);
        if (cycle.rowCount) throw new WebError(409, 'Папку нельзя переместить в себя или во вложенную папку.');
      }
      const parentId = change.parentId === undefined ? current.parent_id : change.parentId;
      const { rows } = await client.query<FolderRow>(`
        UPDATE cad_library_folders SET name=$3,parent_id=$4 WHERE owner_key=$1 AND id=$2
        RETURNING id,name,parent_id
      `, [owner, id, change.name ?? current.name, parentId]);
      return folderView(rows[0]);
    });
  }

  async deleteFolder(owner: string, id: string): Promise<void> {
    await this.mutate(owner, async client => {
      const deleted = await client.query(`
        DELETE FROM cad_library_folders f WHERE f.owner_key=$1 AND f.id=$2
          AND NOT EXISTS (SELECT 1 FROM cad_library_folders child WHERE child.owner_key=f.owner_key AND child.parent_id=f.id)
          AND NOT EXISTS (SELECT 1 FROM cad_projects p WHERE p.owner_key=f.owner_key AND p.folder_id=f.id)
      `, [owner, id]);
      if (deleted.rowCount) return;
      await this.folder(client, owner, id);
      throw new WebError(409, 'Можно удалить только пустую папку.');
    });
  }

  async project(owner: string, id: string) {
    return this.readProject(owner, id);
  }

  async updateProject(owner: string, id: string, change: ProjectChange) {
    return this.mutate(owner, async client => {
      const project = await client.query(`
        SELECT id FROM cad_projects WHERE owner_key=$1 AND id=$2 AND kind='import' FOR UPDATE
      `, [owner, id]);
      if (!project.rowCount) throw projectNotFound();
      if (change.folderId) await this.folder(client, owner, change.folderId);
      await client.query(`
        UPDATE cad_projects
        SET folder_id=CASE WHEN $3::boolean THEN $4::uuid ELSE folder_id END,
            order_number=CASE WHEN $5::boolean THEN $6::text ELSE order_number END,
            price_byn=CASE WHEN $7::boolean THEN $8::numeric ELSE price_byn END,
            updated_at=clock_timestamp()
        WHERE owner_key=$1 AND id=$2 AND kind='import'
      `, [owner, id, change.folderId !== undefined, change.folderId ?? null, change.orderNumber !== undefined,
        change.orderNumber ?? null, change.priceByn !== undefined, change.priceByn ?? null]);
      return this.readProject(owner, id, client);
    });
  }

  private async readProject(owner: string, id: string, client?: PoolClient) {
    const [project] = await this.cad.listLibrary(owner, { projectId: id }, client);
    if (!project) throw projectNotFound();
    return project;
  }

  private async folder(client: PoolClient, owner: string, id: string) {
    const { rows } = await client.query<FolderRow>(`
      SELECT id,name,parent_id FROM cad_library_folders WHERE owner_key=$1 AND id=$2
    `, [owner, id]);
    if (!rows[0]) throw folderNotFound();
    return rows[0];
  }

  private async mutate<T>(owner: string, action: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.transaction(async client => {
      // Перемещение папок, удаление и назначение проекта проверяют одно состояние дерева.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['cad-library', owner])]);
      return action(client);
    });
  }

  private async transaction<T>(action: (client: PoolClient) => Promise<T>, snapshot = false): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query(snapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      const result = await action(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
