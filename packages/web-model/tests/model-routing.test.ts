import { afterEach, expect, it, vi } from 'vitest';
import { planWebTurn } from '../src/index.js';

vi.mock('../src/reference-detail.js', () => ({
  detailViews: async () => [{ caption: 'После коррекции перспективы', data: Buffer.from('Иллюстрация') }],
}));
vi.mock('../src/reference-preview.js', () => ({
  makeReviewImage: async () => Buffer.from('Проекции CAD'),
}));

const origin = 'http://127.0.0.1:12345';
const model = 'vision-check-free';
const reference = {
  subject: 'Шкаф', mounting: 'floor', drawers: 0, doors: 1, drawerArrangement: 'unclear',
  frontMachining: 'grooves', ringsPerFront: 1, handles: 'none',
  carcass: 'unclear', front: 'unclear', hardware: [], observations: [],
  allowScaleEstimate: false, wantsDesign: true,
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('использует выбранную бесплатную модель для фото, уточнения, планирования и визуальной сверки', async () => {
  vi.stubEnv('PERO_OPENCODE_URL', origin);
  vi.stubEnv('PERO_OPENCODE_PROTOCOL', '1');
  vi.stubEnv('PERO_OPENCODE_PASSWORD', undefined);
  const completions = [
    reference, reference,
    {
      name: 'furniture_apply',
      arguments: {
        text: 'Шкаф с профильной выборкой.',
        modules: [{
          id: 'cabinet', name: 'Шкаф', width: 700, height: 720, depth: 400, doors: 1,
          frontMilling: { count: 1, inset: 20, spacing: 10, profile: [[-2, 0], [0, 1], [2, 0]] },
        }],
      },
    },
    { matches: true, differences: [] },
  ];
  const calls: Array<{ model: { providerID: string; modelID: string }; parts: { type: string }[] }> = [];
  const replies = new Map<string, unknown>();
  let session = 0;
  const removed: string[] = [];

  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, options?: RequestInit) => {
    const address = String(input);
    if (address === 'https://opencode.ai/inference/v1/models') return Response.json({ data: [] });
    if (address === origin + '/config/providers') {
      return Response.json({ providers: [{ id: 'opencode', models: {
        [model]: { id: model, name: 'Free с фото', cost: { input: 0, output: 0 }, capabilities: { input: { image: true } } },
      } }] });
    }
    if (address === origin + '/session' && options?.method === 'POST') {
      return Response.json({ id: 'ses_check_' + ++session });
    }
    if (address === origin + '/event') return new Response(null, { status: 204 });
    if (address === origin + '/session/status') return Response.json({});
    if (address.startsWith(origin + '/session/ses_check_') && address.endsWith('/prompt_async') && options?.method === 'POST') {
      calls.push(JSON.parse(String(options?.body)));
      const structured = completions[calls.length - 1];
      if (!structured) throw new Error('Лишний запрос к модели');
      replies.set(address.slice(0, -'/prompt_async'.length), structured);
      return new Response(null, { status: 204 });
    }
    if (address.startsWith(origin + '/session/ses_check_') && address.endsWith('/message?limit=1')) {
      const path = address.slice(0, -'/message?limit=1'.length);
      const structured = replies.get(path);
      if (!structured) throw new Error('Запрошен результат неизвестной сессии');
      return Response.json([{ info: { role: 'assistant', sessionID: path.split('/').at(-1), time: { completed: 1 }, providerID: 'opencode', modelID: model, structured } }]);
    }
    if (address.startsWith(origin + '/session/ses_check_') && options?.method === 'DELETE') {
      removed.push(address);
      return Response.json({});
    }
    throw new Error('Незапланированный запрос: ' + address);
  }));

  const result = await planWebTurn({
    text: 'Шкаф 700×720×400 с фрезеровкой по фото.',
    current: null, history: [], modelId: 'opencode/' + model,
    images: [{ mimeType: 'image/png', data: Buffer.from('Референс').toString('base64') }],
  });
  expect(result.kind).toBe('propose');
  expect(calls).toHaveLength(4);
  expect(session).toBe(4);
  expect(removed).toHaveLength(4);
  expect(calls.map((call) => call.model)).toEqual(Array.from({ length: 4 }, () => ({
    providerID: 'opencode', modelID: model,
  })));
  expect(calls.map((call) => call.parts.filter((part) => part.type === 'file').length)).toEqual([1, 1, 1, 3]);
});
