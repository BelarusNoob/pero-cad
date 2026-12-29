import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@bazis/storage';
import { JournalConflict, SessionJournal, type SessionKey } from '../../studio/agent/journal.js';

const db = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const scope = (): SessionKey => ({ workspaceId: 'company', itemId: randomUUID() });

describe.skipIf(!db)('Журнал диалога по изделию', () => {
  const schema = 'studio_session_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let journal: SessionJournal;
  let created = false;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: db });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    created = true;
    pool = new pg.Pool({ connectionString: db, options: '-c search_path=' + schema + ',pg_catalog' });
    expect((await pool.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
    await migrate(pool, migrations);
    expect(await migrate(pool, migrations)).toEqual([]);
    journal = new SessionJournal(pool);
  });

  afterAll(async () => {
    await pool?.end();
    if (created) await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin?.end();
  });

  it('после переподключения читает только пропущенные события, по порядку и без потери вложенных данных', async () => {
    const item = scope();
    expect(await journal.read(item)).toEqual([]);
    const event = { type: 'send', text: 'Полка 800 мм', attachments: [{ id: 'пример' }] };
    const pending = journal.append(item, 0, 'send:1', event);
    event.attachments[0].id = 'замена';
    const first = await pending;
    expect(first).toMatchObject({ seq: 1, key: 'send:1', event: { attachments: [{ id: 'пример' }] } });
    expect(new Date(first.at).toISOString()).toBe(first.at);
    const second = await journal.append(item, 1, 'action:1', { type: 'tool_start', name: 'measure' });
    const third = await journal.append(item, 2, 'revision:1', { type: 'revision', id: 'v1' });
    const reopened = new SessionJournal(pool);
    expect(await reopened.read(item)).toEqual([first, second, third]);
    expect(await reopened.read(item, 1)).toEqual([second, third]);
    expect(await reopened.read(item, 3)).toEqual([]);
  });

  it('при одновременной отправке одной команды даёт право на запуск ровно одному процессу', async () => {
    const item = scope();
    const event = { type: 'start', request: 'создать' };
    const results = await Promise.allSettled(Array.from({ length: 8 }, () =>
      new SessionJournal(pool).append(item, 0, 'start', event)));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(JournalConflict);
    await expect(journal.append(item, 1, 'start', event)).rejects.toBeInstanceOf(JournalConflict);
    await expect(journal.append(item, 1, 'start', { type: 'other' })).rejects.toBeInstanceOf(JournalConflict);
    expect(await journal.read(item)).toHaveLength(1);
    expect((await journal.append(item, 1, 'next', {})).seq).toBe(2);
  });

  it('различает конфликт версии и недопустимые аргументы, не резервирует пропущенные номера', async () => {
    const item = scope();
    await expect(journal.append(item, 2, 'early', {})).rejects.toBeInstanceOf(JournalConflict);
    await journal.append(item, 0, 'first', {});
    const results = await Promise.allSettled([
      journal.append(item, 1, 'edit', { type: 'edit' }),
      new SessionJournal(pool).append(item, 1, 'stop', { type: 'stop' }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(JournalConflict);
    await expect(journal.append(item, 1, 'late', {})).rejects.toBeInstanceOf(JournalConflict);
    await journal.append(item, 2, 'early', {});
    expect((await journal.read(item)).map(row => row.seq)).toEqual([1, 2, 3]);
  });

  it('разделяет историю и ключи команд между изделиями и рабочими областями', async () => {
    const a = scope(), b = scope(), c = { ...a, workspaceId: 'another' };
    const rows = await Promise.all([a, b, c].map((item, index) => journal.append(item, 0, 'start', { index })));
    for (const [index, item] of [a, b, c].entries()) {
      expect(rows[index].seq).toBe(1);
      expect(await journal.read(item)).toEqual([rows[index]]);
    }
  });

  it('проверяет идентификаторы и курсор до записи', async () => {
    const item = scope();
    for (const key of ['', ' ', 'a'.repeat(256), 'x\n']) {
      await expect(journal.append(item, 0, key, {})).rejects.toThrow();
      await expect(journal.read({ ...item, workspaceId: key })).rejects.toThrow();
      await expect(journal.append({ ...item, itemId: key }, 0, 'one', {})).rejects.toThrow();
    }
    for (const cursor of [-1, 0.1, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(journal.read(item, cursor)).rejects.toThrow();
      await expect(journal.append(item, cursor, 'one', {})).rejects.toThrow();
    }
    expect(await journal.read(item)).toEqual([]);
    const key = 'и'.repeat(255);
    expect((await journal.append(item, 0, key, {})).key).toBe(key);
  });
});
