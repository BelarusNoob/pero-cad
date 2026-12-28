import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '@bazis/storage';
import { approvalProfileConfig, createApprovalModels } from '../../apps/api/src/web/approval3d-model-runtime.js';
import { Approval3dStore } from '../../apps/api/src/web/approval3d-store.js';
import { WebError } from '../../apps/api/src/web/types.js';
import type { ModelCall } from '../../packages/web-model/src/go.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const ai = 'openai:gpt-6.3-astra';
const go = 'go:glm-5.3-flash';

describe.skipIf(!database)('Журнал отправок модели в согласовании', () => {
  const schema = 'model_attempts_' + randomUUID().replaceAll('-', '');
  const send = vi.fn<typeof fetch>();
  let admin: pg.Pool;
  let pool: pg.Pool;
  let created = false;

  beforeAll(async () => {
    vi.stubGlobal('fetch', send);
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    expect((await pool.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
    await migrate(pool, fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url)));
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await pool?.end();
    if (admin) {
      if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE "${schema}".cad_approval3d_provider_attempts, "${schema}".cad_approval3d_turns`);
    send.mockReset().mockImplementation(async (url, init) => {
      if (String(url) !== 'https://api.openai.com/v1/responses' || init?.method !== 'POST') throw new Error('Вызов запрещён');
      return Response.json({
        status: 'completed', model: 'gpt-6.3-astra', service_tier: 'default',
        output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{}' }] }],
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      });
    });
  });

  function models(cap = 8) {
    return createApprovalModels(pool, approvalProfileConfig({
      PERO_APPROVAL3D_PROFILE_OWNERS: 'qa,qa2', PERO_APPROVAL3D_PROFILES: [ai, go].join(','),
      PERO_APPROVAL3D_OPENAI_API_KEY: 'mock-ai', PERO_APPROVAL3D_OPENAI_MAX_CALLS: String(cap),
      OPENCODE_GO_API_KEY: 'mock-go', PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY: '1',
    }));
  }

  async function turn(owner = 'employee:qa', key: string = randomUUID()) {
    const revisionId = randomUUID();
    await pool.query(`
      INSERT INTO cad_approval3d_turns (owner_key,request_key,request_hash,revision_id)
      VALUES ($1,$2,'test',$3) ON CONFLICT (owner_key,request_key) DO UPDATE
      SET revision_id=excluded.revision_id, started_at=clock_timestamp()
    `, [owner, key, revisionId]);
    return { owner, key, revisionId, selected: ai as typeof ai, beforeCall: async () => {}, imported: false };
  }

  function call(valid = true): ModelCall {
    return {
      session: 'mock', deadline: Date.now() + 30000, tools: [], stage: 'planning', jsonObject: true,
      messages: [{ role: 'system', content: 'Верни JSON.' }, { role: 'user', content: 'Тест' }],
      outputValidator: { operation: 'approval3d_design', validate: () => valid },
    };
  }

  const rows = async () => (await pool.query('SELECT * FROM cad_approval3d_provider_attempts ORDER BY attempt')).rows;

  it('сохраняет ключ явного хода, истёкшего до первого резерва', async () => {
    const store = new Approval3dStore(pool);
    const owner = 'employee:qa';
    const key = randomUUID();
    const prepare = vi.fn(async (revisionId?: string): Promise<never> => {
      const bound = models().bind({
        owner, key, revisionId: revisionId!, imported: false, selected: ai,
        beforeCall: async () => {
          await pool.query("UPDATE cad_approval3d_turns SET started_at=clock_timestamp()-interval '7 minutes' WHERE request_key=$1", [key]);
        },
      });
      await bound.invoke(call());
      throw new Error('Внеплановая отправка');
    });
    for (let i = 0; i < 2; i++) {
      await expect(store.turn(owner, key, 'test', prepare, true)).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it('не отправляет по вчерашнему резерву после ожидания проверки прав', async () => {
    const args = await turn();
    const bound = models(1).bind({ ...args, beforeCall: async () => {
      await pool.query(`
        UPDATE cad_approval3d_provider_attempts SET reserved_at=date_trunc('day', clock_timestamp(), 'UTC')-interval '10 milliseconds'
      `);
    } });
    await expect(bound.invoke(call())).rejects.toMatchObject({ statusCode: 409 });
    expect(await rows()).toMatchObject([{ state: 'failed' }]);
    await models(1).bind(await turn()).invoke(call());
    await expect(models(1).bind(await turn()).invoke(call())).rejects.toMatchObject({ statusCode: 429 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('проверяет переход через полночь UTC синхронно перед отправкой', async () => {
    const args = await turn();
    const { rows: [{ midnight }] } = await pool.query<{ midnight: Date }>(
      "SELECT date_trunc('day', clock_timestamp(), 'UTC') + interval '24 hours' AS midnight",
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(midnight.getTime() - 10);
    try {
      const bound = models(1).bind({ ...args, beforeCall: async () => {
        if ((await rows()).length) clock.mockReturnValue(midnight.getTime() + 10);
      } });
      await expect(bound.invoke(call())).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      clock.mockRestore();
    }
    expect(await rows()).toMatchObject([{ state: 'failed' }]);
    expect(send).not.toHaveBeenCalled();
  });

  it('останавливает отправку, если срок хода истёк после фиксации резерва', async () => {
    const bound = models().bind({ ...await turn(), beforeCall: async () => {
      if ((await rows()).length) await pool.query("UPDATE cad_approval3d_turns SET started_at=clock_timestamp()-interval '7 minutes'");
    } });
    await expect(bound.invoke(call())).rejects.toMatchObject({ statusCode: 409 });
    expect(await rows()).toMatchObject([{ state: 'failed' }]);
    expect(send).not.toHaveBeenCalled();
  });

  it('два владельца на последнем общем месте делают только одну отправку', async () => {
    const a = await turn();
    const b = await turn('employee:qa2', a.key);
    const results = await Promise.allSettled([a, b].map(args => models(1).bind(args).invoke(call())));
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(x => x.status === 'rejected')).toMatchObject({ reason: { statusCode: 429 } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await rows()).toMatchObject([{ profile_id: ai, actual: ai, state: 'answered', input_tokens: '2', output_tokens: '1' }]);
    expect(JSON.stringify(await rows())).not.toMatch(/employee|mock|Верни|Тест/);
    expect(JSON.stringify(await rows())).not.toContain(a.key);
  });

  it('ошибка после фиксации резерва сохраняет расход и навсегда закрывает ключ для новой отправки', async () => {
    const args = await turn();
    let atSend: unknown;
    send.mockImplementationOnce(async () => {
      atSend = await rows();
      throw new Error('mock');
    });
    const first = models(1).bind(args);
    await expect(first.invoke(call())).rejects.toMatchObject({ code: expect.stringMatching(/^PROVIDER_/) });
    expect(atSend).toMatchObject([{ state: 'reserved' }]);
    expect(await rows()).toMatchObject([{ state: 'failed', actual: null }]);
    await expect(first.invoke(call())).rejects.toMatchObject({ statusCode: 409 });
    await expect(models(1).bind(await turn()).invoke(call())).rejects.toMatchObject({ statusCode: 429 });
    await pool.query("UPDATE cad_approval3d_provider_attempts SET reserved_at=reserved_at-interval '1 day'");
    const retry = await turn(args.owner, args.key);
    const fallback = vi.fn();
    for (const selected of [ai, go, undefined] as const) {
      const bound = models(1).bind({ ...retry, selected, fallback });
      await expect(bound.invoke(call())).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(fallback).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    await models(1).bind(await turn()).invoke(call());
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('при отзыве прав во время ожидания слота исключает отправку после фиксации резерва', async () => {
    const args = await turn();
    const bound = models().bind({ ...args, beforeCall: async () => {
      if ((await rows()).length) throw new WebError(401, 'Войдите снова.');
    } });
    await expect(bound.invoke(call())).rejects.toMatchObject({ statusCode: 401 });
    expect(send).not.toHaveBeenCalled();
    expect(await rows()).toMatchObject([{ state: 'failed' }]);
    await expect(models().bind(args).invoke(call())).rejects.toMatchObject({ statusCode: 409 });
    expect(send).not.toHaveBeenCalled();
  });

  it('учитывает каждую коррекцию в одном запуске и останавливается после четвёртой отправки', async () => {
    const bound = models().bind(await turn());
    for (let i = 1; i <= 4; i++) {
      await expect(bound.invoke(call(false))).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    }
    await expect(bound.invoke(call())).rejects.toMatchObject({ statusCode: 429 });
    const attempts = await rows();
    expect(attempts.map(row => row.attempt)).toEqual([1, 2, 3, 4]);
    expect(new Set(attempts.map(row => row.run_id)).size).toBe(1);
    expect(attempts.every(row => row.state === 'invalid' && row.actual === ai)).toBe(true);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('исключает просроченный и перехваченный ход до отправки и не расходует место', async () => {
    const args = await turn();
    await pool.query("UPDATE cad_approval3d_turns SET started_at=started_at-interval '7 minutes'");
    await expect(models().bind(args).invoke(call())).rejects.toMatchObject({ statusCode: 409 });
    await turn(args.owner, args.key);
    await expect(models().bind(args).invoke(call())).rejects.toMatchObject({ statusCode: 409 });
    expect(send).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });
});
