import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callModel, type ModelCall } from '../src/go.js';
import { fastPerceptionCall } from '../src/fast-perception.js';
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
  it('пишет идентичность валидной команды и числовую usage из последнего события потока', async () => {
    const call = request();
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).toMatchObject({ stream: true, stream_options: { include_usage: true } });
      return sse([
        { model: 'glm-5.3-flash', choices: [{ index: 0, delta: { reasoning_content: sensitive } }] },
        command('{"width":680}'), { choices: [{ index: 0, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 4852, completion_tokens: 938,
          completion_tokens_details: { reasoning_tokens: 223 }, prompt_tokens_details: { cached_tokens: 0 }, unrelated: sensitive } },
      ]);
    });
    vi.stubGlobal('fetch', fetch);
    const { receipts, result } = trace(() => callModel(call));
    const accepted = await result;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(accepted.tool_calls?.[0].function.arguments).toBe('{"width":680}');
    expect(receipts).toHaveLength(2);
    const [start, finish] = receipts;
    expect(start).toEqual({ id: expect.any(String), providerId: 'opencode-go', modelId: 'glm-5.3-flash',
      stage: 'planning', status: 'running', startedAt: expect.any(String) });
    expect(finish).toEqual({ ...start, status: 'completed', finishedAt: expect.any(String), validation: 'command-validated',
      operation: 'furniture_apply', durationMs: expect.any(Number),
      usage: { promptTokens: 4852, completionTokens: 938, reasoningTokens: 223, cachedTokens: 0 },
    });
    expect(finish.durationMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(finish.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(start.startedAt));
    expect(JSON.stringify(receipts)).not.toContain(sensitive);
    expect(JSON.stringify(receipts)).not.toContain('private-provider-tool');
  });

  it('пишет валидированную операцию reference только после семантического разбора plain JSON', async () => {
    const base = request();
    const input = { text: 'Спроектируй шкаф.', history: [], current: null, images: [{ mimeType: 'image/png' as const, data: 'AA==' }] };
    const call = { ...fastPerceptionCall(input, base, { responseFormat: 'json', imageSizes: [{ width: 1280, height: 720 }] }), stage: 'reference' as const };
    const modelJson = { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [
      { id: 'cabinet', kind: 'cabinet', bbox: [1000, 50, 1200, 650], faces: [
        { kind: 'door', bbox: [1010, 55, 1195, 640] },
      ] },
    ] };
    const plain = (content: unknown) => sse([
      { choices: [{ delta: { content: JSON.stringify(content) }, finish_reason: 'stop' }], model: 'glm-5.3-flash' },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 25 } },
    ]);
    vi.stubGlobal('fetch', async () => plain(modelJson));
    const parsed = trace(() => callModel(call));
    await parsed.result;
    expect(parsed.receipts.at(-1)).toMatchObject({ status: 'completed', stage: 'reference', validation: 'command-validated',
      operation: 'furniture_perceive_casework', usage: { promptTokens: 100, completionTokens: 25 } });
    vi.stubGlobal('fetch', async () => plain({ ...modelJson, sources: [{ image: 2, role: 'appearance' }], visualImage: 2 }));
    const invalid = trace(() => callModel(call));
    await expect(invalid.result).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    expect(invalid.receipts.at(-1)).toMatchObject({ status: 'failed', errorCode: 'MODEL_INVALID', usage: { promptTokens: 100, completionTokens: 25 } });
    expect(invalid.receipts.at(-1)).not.toHaveProperty('operation');
    expect(invalid.receipts.at(-1)).not.toHaveProperty('validation');
  });

  it('фиксирует фактическое usage после finish_reason length без признака принятой команды', async () => {
    const call = request();
    vi.stubGlobal('fetch', async () => sse([command('{"width":680}'), { choices: [{ finish_reason: 'length' }] },
      { choices: [], usage: { completion_tokens: 35, prompt_tokens_details: { cached_tokens: 0 } } }]));
    const { receipts, result } = trace(() => callModel(call));
    await expect(result).rejects.toMatchObject({ code: 'PROVIDER_OUTPUT_LIMIT', limit: { reportedOutputTokens: 35 } });
    expect(receipts.at(-1)).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_OUTPUT_LIMIT', usage: { completionTokens: 35, cachedTokens: 0 } });
    expect(receipts.at(-1)).not.toHaveProperty('operation');
  });

  it('не сохраняет строковые, отрицательные, чрезмерные и отсутствующие счётчики', async () => {
    const call = request();
    vi.stubGlobal('fetch', async () => Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', tool_calls: [{ id: 'fixture', type: 'function', function: { name: 'furniture_apply', arguments: '{"width":680}' } }],
    } }], usage: { prompt_tokens: '600', completion_tokens: -1, completion_tokens_details: { reasoning_tokens: 4_000_000_000 } } }));
    const { receipts, result } = trace(() => callModel(call));
    await result;
    expect(receipts.at(-1)).not.toHaveProperty('usage');
    expect(receipts.at(-1)).toMatchObject({ status: 'completed', operation: 'furniture_apply' });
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
