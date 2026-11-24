import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callModel, type ModelCall } from '../src/go.js';
import { furnitureTool } from '../src/model-steps.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';

const tool = furnitureTool('furniture_apply', 'Собрать панели', z.object({ width: z.number().positive() }).strict());
const sensitive = 'PRIVATE-AUDIT-FIXTURE-DO-NOT-STORE';

function request(): ModelCall {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'fixture-' + sensitive);
  return {
    session: 'project-fixture', deadline: Date.now() + 4000, stage: 'planning',
    forceTool: 'furniture_apply', tools: [tool], messages: [{ role: 'user', content: sensitive }],
  };
}

function trace<T>(run: () => Promise<T>) {
  const receipts: ProviderCallReceipt[] = [];
  return { receipts, result: withProviderReceipts(async receipt => { receipts.push(receipt); }, run) };
}

function sse(chunks: unknown[], terminal = true) {
  return new Response(chunks.map(entry => `data: ${JSON.stringify(entry)}\r\n\r\n`).join('') +
    (terminal ? 'data: [DONE]\r\n\r\n' : ''), { headers: { 'content-type': 'text/event-stream' } });
}

function command(args: string, name = 'furniture_apply') {
  return { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'private-provider-tool', type: 'function',
    function: { name, arguments: args } }] } }] };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Квитанция фактического запроса модели', () => {
  it('пишет только адрес модели и этап, подтверждая валидную JSON-команду из реального потока', async () => {
    const call = request();
    const fetch = vi.fn(async () => sse([
      { model: 'glm-5.3-flash', choices: [{ index: 0, delta: { reasoning_content: sensitive } }] },
      command('{"width":680}'), { choices: [{ index: 0, finish_reason: 'tool_calls' }] },
    ]));
    vi.stubGlobal('fetch', fetch);
    const { receipts, result } = trace(() => callModel(call));
    const accepted = await result;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(accepted.tool_calls?.[0].function.arguments).toBe('{"width":680}');
    expect(receipts).toHaveLength(2);
    const [start, finish] = receipts;
    expect(start).toEqual({ id: expect.any(String), providerId: 'opencode-go', modelId: 'glm-5.3-flash',
      stage: 'planning', status: 'running', startedAt: expect.any(String) });
    expect(finish).toEqual({ ...start, status: 'completed', finishedAt: expect.any(String), validation: 'command-validated' });
    expect(Date.parse(finish.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(start.startedAt));
    expect(JSON.stringify(receipts)).not.toContain(sensitive);
    expect(JSON.stringify(receipts)).not.toContain('private-provider-tool');
  });

  it.each([
    [401, 'PROVIDER_AUTH'], [403, 'PROVIDER_AUTH'], [429, 'PROVIDER_RATE_LIMIT'],
  ])('регистрирует безопасный код HTTP %d', async (status, code) => {
    const call = request();
    vi.stubGlobal('fetch', async () => new Response(sensitive, { status }));
    const { receipts, result } = trace(() => callModel(call));
    await expect(result).rejects.toMatchObject({ code });
    expect(receipts.map(({ status }) => status)).toEqual(['running', 'failed']);
    expect(receipts[1]).toMatchObject({ id: receipts[0].id, errorCode: code, finishedAt: expect.any(String) });
    expect(receipts[1]).not.toHaveProperty('validation');
    expect(JSON.stringify(receipts)).not.toContain(sensitive);
  });

  it('помечает оборванный поток ошибкой даже с частичными инструментами', async () => {
    const call = request();
    vi.stubGlobal('fetch', async () => sse([command('{"width":')], false));
    const { receipts, result } = trace(() => callModel(call));
    await expect(result).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(receipts.at(-1)).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_UNAVAILABLE' });
  });

  it('фиксирует отказ провайдера с явной причиной завершения, даже если до неё пришли аргументы', async () => {
    const call = request();
    vi.stubGlobal('fetch', async () => sse([command('{"width":680}'), { choices: [{ finish_reason: 'content_filter' }] }]));
    const { receipts, result } = trace(() => callModel(call));
    await expect(result).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(receipts.at(-1)).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_ERROR' });
  });

  it('различает завершение ответа, совпадение формата команды и ошибочную фактическую модель', async () => {
    const call = request();
    vi.stubGlobal('fetch', async () => sse([command('{"width":"not-mm"}')], true));
    const malformed = trace(() => callModel(call));
    await malformed.result;
    expect(malformed.receipts.at(-1)).toMatchObject({ status: 'completed', validation: 'response-completed' });
    vi.stubGlobal('fetch', async () => sse([{ ...command('{"width":680}'), model: sensitive }]));
    const mismatch = trace(() => callModel(call));
    await expect(mismatch.result).rejects.toMatchObject({ code: 'PROVIDER_MODEL_MISMATCH' });
    expect(mismatch.receipts.at(-1)).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_MODEL_MISMATCH' });
    expect(JSON.stringify(mismatch.receipts)).not.toContain(sensitive);
  });

  it('запускает запрос только после успешной записи подтверждения', async () => {
    const call = request();
    const fetch = vi.fn(async () => sse([command('{"width":680}')], true));
    vi.stubGlobal('fetch', fetch);
    const task = withProviderReceipts(async () => { throw Error(sensitive); }, () => callModel(call));
    await expect(task).rejects.toMatchObject({ code: 'RECEIPT_UNAVAILABLE' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
