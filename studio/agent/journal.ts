import type { Pool } from 'pg';

export type SessionKey = { workspaceId: string; itemId: string };
export type Entry = { seq: number; key: string; event: Record<string, unknown>; at: string };

export class JournalConflict extends Error {
  constructor() {
    super('В журнале появились новые события или эта команда уже записана.');
    this.name = 'JournalConflict';
  }
}

function checkId(value: string) {
  if (typeof value !== 'string' || value.length > 255 || !value.trim() || /[\p{C}\p{Zl}\p{Zp}]/u.test(value))
    throw new Error('В журнале нужен корректный идентификатор.');
}

function checkCursor(scope: SessionKey, seq: number) {
  checkId(scope.workspaceId);
  checkId(scope.itemId);
  if (!Number.isSafeInteger(seq) || seq < 0)
    throw new Error('Номер события должен быть целым неотрицательным числом.');
}

type Row = { seq: string; event_key: string; event: Entry['event']; recorded_at: Date };

function entry(row: Row): Entry {
  return { seq: Number(row.seq), key: row.event_key, event: row.event, at: row.recorded_at.toISOString() };
}

export class SessionJournal {
  constructor(private readonly pool: Pick<Pool,'query'>) {}

  async read(scope: SessionKey, after = 0): Promise<Entry[]> {
    checkCursor(scope, after);
    const result = await this.pool.query<Row>(`
      SELECT seq, event_key, event, recorded_at FROM studio_session_events
      WHERE workspace_id = $1 AND item_id = $2 AND seq > $3 ORDER BY seq`,
      [scope.workspaceId, scope.itemId, after]);
    return result.rows.map(entry);
  }

  async append(scope: SessionKey, expected: number, key: string, event: Record<string, unknown>): Promise<Entry> {
    checkCursor(scope, expected);
    checkId(key);
    // Даже при одинаковом снимке у двух процессов уникальность номера и ключа
    // разрешит запись одному. Возвращаем результат только после фиксации в БД.
    const result = await this.pool.query<Row>(`
      INSERT INTO studio_session_events (workspace_id, item_id, seq, event_key, event)
      SELECT $1, $2, $3::bigint + 1, $4, $5::jsonb
      WHERE $3::bigint = COALESCE((
        SELECT max(seq) FROM studio_session_events WHERE workspace_id = $1 AND item_id = $2
      ), 0)
      ON CONFLICT DO NOTHING
      RETURNING seq, event_key, event, recorded_at`,
      [scope.workspaceId, scope.itemId, expected, key, JSON.stringify(event)]);
    if (!result.rowCount) throw new JournalConflict();
    return entry(result.rows[0]);
  }
}
