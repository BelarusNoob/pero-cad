import { afterEach, describe, expect, it, vi } from 'vitest';
import { planWebTurn, webSpecSchema, compileWebModel } from '../src/index.js';

function response(name: string, args: unknown) {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: 'assistant',
            tool_calls: [
              {
                type: 'function',
                id: 'action',
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}
const input = {
  text: 'Выдвинь ящик',
  images: [],
  history: [],
  sessionId: 'test',
  current: webSpecSchema.parse({
    version: 1,
    name: 'Тумба',
    assemblies: [{ id: 'tok', name: 'Тумба', template: 'round-drawer-430' }],
  }),
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe('Планирование через OpenCode Go', () => {
  it('не принимает текст об изменении как выполненную правку и сверяет исправленную геометрию', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        response('furniture_apply', { text: 'Выдвинул ящик.' }),
      )
      .mockResolvedValueOnce(
        response('furniture_set_assembly_state', {
          id: 'tok',
          configuration: 'open',
        }),
      );
    vi.stubGlobal('fetch', request);
    const result = await planWebTurn(input);
    expect(request).toHaveBeenCalledTimes(2);
    if (result.kind !== 'propose') throw Error('Ожидалась правка');
    const closed = compileWebModel(input.current),
      open = compileWebModel(result.spec);
    expect(open.scene.bounds.min[2] - closed.scene.bounds.min[2]).toBeCloseTo(
      -80,
      5,
    );
  });
  it('использует отдельную параметрическую операцию для гнутой панели', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response('furniture_bent_panel', {
          id: 'fascia',
          name: 'Гнутый фасад',
          outerRadius: 220,
          thickness: 8,
          height: 180,
          startDegrees: 0,
          arcDegrees: 90,
          materialId: 'front-oak',
        }),
      ),
    );
    const result = await planWebTurn({
      ...input,
      text: 'Сделай радиусный фасад',
      current: null,
    });
    if (result.kind !== 'propose') throw Error('Ожидалась конструкция');
    const c = compileWebModel(result.spec);
    expect(c.scene.panels[0].bend?.outerRadius).toBe(220);
    expect(c.scene.bounds.max).toEqual([220, 180, 220]);
  });
});
