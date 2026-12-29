import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Api, AssistantMessage, Context, Model } from '@earendil-works/pi-ai';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { migrate } from '@bazis/storage';
import pg from 'pg';
import { expect, it } from 'vitest';
import { SessionArchive } from '../../studio/agent/archive.js';
import { SessionJournal } from '../../studio/agent/journal.js';
import { DesignSession } from '../../studio/agent/session.js';
import { Workspace } from '../../studio/agent/workspace.js';

const db = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));

it.skipIf(!db)('восстанавливает вопрос Pi и эскиз из архива, продолжает у другой модели ровно один раз', async () => {
  const scope = { workspaceId: 'company', itemId: randomUUID() };
  const schema = 'studio_dialog_' + randomUUID().replaceAll('-', '');
  const root = await mkdtemp(join(tmpdir(), 'pero-dialog-'));
  const admin = new pg.Pool({ connectionString: db });
  let created = false;

  const image = { type: 'image' as const, mimeType: 'image/png', data: 'AQIDBA==' };
  const first = { id: 'm1', mode: 'now' as const, userId: 'engineer', profile: 'first',
    input: { text: 'Нужна полка как на эскизе', images: [image] } };
  const question = { question: 'Какая ширина в миллиметрах?', options: ['650', '830'], imageIndex: 0 };
  const second = { id: 'm2', mode: 'now' as const, userId: 'engineer', profile: 'second',
    input: { answers: [{ question: question.question, answer: '775 мм' }] } };
  const answer = 'Принял ширину 775 мм.';
  const requests: { profile: string; context: Context }[] = [];

  function provider({ profile }: { profile: string }) {
    const model: Model<Api> = { id: profile, name: profile, provider: 'fixture', api: 'openai-responses',
      baseUrl: 'https://example.test', reasoning: false, input: ['text', 'image'], maxTokens: 2000, contextWindow: 8000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    return { model, streamFn: (selected: Model<Api>, context: Context) => {
      requests.push({ profile: selected.id, context: structuredClone(context) });
      const asking = requests.length === 1;
      const reason = asking ? 'toolUse' : 'stop';
      const msg: AssistantMessage = { role: 'assistant', api: model.api, provider: model.provider,
        model: selected.id, timestamp: Date.now(), stopReason: reason,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
        content: asking
          ? [{ type: 'toolCall', id: 'call_question', name: 'ask_user', arguments: { questions: [question] } }]
          : [{ type: 'text', text: answer }] };
      const stream = new AssistantMessageEventStream();
      stream.push({ type: 'start', partial: msg });
      stream.push({ type: 'done', reason, message: msg });
      stream.end();
      return stream;
    } };
  }

  // Два подключения не делят экземпляры хранилищ, соединения или память рабочего процесса.
  async function connected<T>(run: (session: DesignSession, journal: SessionJournal, archive: SessionArchive) => Promise<T>) {
    const pool = new pg.Pool({ connectionString: db, options: '-c search_path=' + schema + ',pg_catalog' });
    try {
      expect((await pool.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
      await migrate(pool, migrations);
      const journal = new SessionJournal(pool);
      const archive = new SessionArchive(root);
      const session = new DesignSession(scope, { provider, journal, archive, workspace: previous =>
        new Workspace(async () => { throw new Error('В этом диалоге нет задачи построения.'); }, join(root, 'unused'), previous) });
      return await run(session, journal, archive);
    } finally { await pool.end(); }
  }

  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    created = true;
    const cursor = await connected(async session => {
      await session.send(first);
      await session.work();
      const events = await session.events();
      expect(events.at(-1)).toMatchObject({ kind: 'end', status: 'questions', questions: [question] });
      expect(requests.map(r => r.profile)).toEqual(['first']);
      return events.at(-1)!.seq;
    });

    await connected(async (session, journal, archive) => {
      await session.send(first);
      await session.work();
      expect(await session.events(cursor)).toEqual([]);
      expect(requests).toHaveLength(1);
      const previous = await journal.read(scope);
      const ref = previous.at(-1)!.event.ref;
      expect(typeof ref).toBe('string');
      const other = { ...scope, workspaceId: 'elsewhere' };
      expect(await journal.read(other)).toEqual([]);
      await expect(archive.load(other, String(ref))).rejects.toThrow();
      const publicEvents = JSON.stringify(await session.events());
      expect(publicEvents).not.toContain(String(ref));
      expect(publicEvents).not.toContain(image.data);

      await Promise.all([session.send(second), session.send(second)]);
      await Promise.all([session.work(), session.work()]);
      expect(requests.map(r => r.profile)).toEqual(['first', 'second']);
      const history = requests[1].context.messages.filter(m => m.role !== 'system');
      expect(history.map(m => m.role)).toEqual(['user', 'assistant', 'toolResult', 'user']);
      expect(history[0].content).toContainEqual(image);
      expect(history[0].content).toContainEqual({ type: 'text', text: first.input.text });
      expect(history[1].content).toMatchObject([{ type: 'toolCall', name: 'ask_user', arguments: { questions: [question] } }]);
      expect(history[2]).toMatchObject({ toolName: 'ask_user', toolCallId: 'call_question', isError: false });
      expect(JSON.stringify(history[3].content)).toContain('775 мм');
      const delta = await session.events(cursor);
      expect(delta.map(row => row.seq)).toEqual(delta.map((_, i) => cursor + i + 1));
      expect(delta.at(-1)).toMatchObject({ kind: 'end', status: 'completed', answer });
      expect((await session.restore()).history.at(-1)).toMatchObject({ role: 'assistant', model: 'second',
        content: [{ type: 'text', text: answer }] });
    });
  } finally {
    try { if (created) await admin.query('DROP SCHEMA "' + schema + '" CASCADE'); }
    finally {
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  }
});
