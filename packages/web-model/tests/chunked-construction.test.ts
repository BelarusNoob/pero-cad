import { describe, expect, it, vi } from 'vitest';
import { buildInParts } from '../src/chunked-construction.js';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import type { StepCall, StepContext } from '../src/model-steps.js';
import type { WebTurnInput } from '../src/planner.js';
import { resolveRetry } from '../src/reference-context.js';
import { compileScene } from '../src/scene.js';
import { modelError, webSpecSchema } from '../src/spec.js';
import { makeValidatedStepCache } from '../src/validated-step-cache.js';

const plan = 'furniture_plan_parts';
const part = 'furniture_build_part';
function reply(name: string, data: unknown): ProviderMessage {
  return { role: 'assistant', tool_calls: [{ id: 'fixture', type: 'function', function: { name, arguments: JSON.stringify(data) } }] };
}
const input: WebTurnInput = {
  text: 'попробуй снова', history: [{ role: 'user', text: 'Сделай эскиз по референсу. Размеры можно оценить.' }],
  current: null, modelId: 'opencode/vision-test', images: [
    { mimeType: 'image/jpeg', data: 'YWJj', name: 'Первое.jpg', source: 'project' },
    { mimeType: 'image/jpeg', data: 'ZGVm', name: 'Второе.jpg', source: 'project' },
    { mimeType: 'image/png', data: 'Z2hp', name: 'Третье.png', source: 'project' },
  ],
};
const brief = 'Проект по второму фото. Третье изображение — текст задания. Разрешён эскиз.';
function context(call: StepCall): StepContext {
  return { session: 'fixture-session', deadline: Date.now() + 120000, call };
}

type Content = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
function userContent(request: ModelCall) {
  return (request.messages[1] as { content: Content[] }).content;
}
const oneNode = { name: 'Пример', assumptions: [], nodes: [{ kind: 'module', id: 'main', label: 'Корпус' }] };

describe('первая редакция по ведомости узлов', () => {
  it('вызывает только один узел за раз и сохраняет все типы узлов, исходные фото и контекст', async () => {
    const nodes = [
      { kind: 'motion', id: 'pull', label: 'Выдвижение вставки', relatedIds: ['details'] },
      { kind: 'module', id: 'base-a', label: 'Левый корпус', images: [2, 2] },
      { kind: 'module', id: 'base-b', label: 'Правый корпус', images: [3, 1] },
      { kind: 'group', id: 'details', label: 'Отдельные детали', relatedIds: ['base-a'] },
      { kind: 'panel', id: 'insert', label: 'Выдвижная вставка', relatedIds: ['details'], images: [2] },
      { kind: 'solid', id: 'support', label: 'Опора', relatedIds: ['details'] },
      { kind: 'assembly', id: 'nightstand', label: 'Круглая тумба' },
      { kind: 'sharedRun', id: 'top', label: 'Общая столешница', relatedIds: ['base-a', 'base-b'] },
      { kind: 'fitting', id: 'fastener', label: 'Крепление', relatedIds: ['base-a'] },
    ];
    const data = new Map<string, unknown>([
      ['base-a', { id: 'base-a', name: 'Левый корпус', x: 0, width: 450, height: 750, depth: 540, countertop: true }],
      ['base-b', { id: 'base-b', name: 'Правый корпус', x: 450, width: 500, height: 750, depth: 540, countertop: true }],
      ['nightstand', { id: 'nightstand', name: 'Круглая тумба', template: 'round-drawer-430', x: 1900 }],
      ['details', { id: 'details', name: 'Отдельные детали', moduleId: 'base-a' }],
      ['insert', { id: 'insert', name: 'Выдвижная вставка', groupId: 'details', plane: 'xy', materialId: 'board-oak', x: 1100, uSize: 360, vSize: 220, thickness: 16 }],
      ['support', { id: 'support', name: 'Опора', groupId: 'details', materialId: 'board-oak', x: 1500,
        geometry: { kind: 'revolution', height: 160, bottomRadius: 32, topRadius: 37 } }],
      ['top', { id: 'top', name: 'Общая столешница', kind: 'countertop', moduleIds: ['base-a', 'base-b'] }],
      ['fastener', { id: 'fastener', name: 'Крепление', sku: 'fixture-001', group: 'fastener', quantity: 3, moduleId: 'base-a' }],
      ['pull', { id: 'pull', label: 'Выдвижение вставки', kind: 'drawer', tracks: [{ type: 'slide', partIds: ['insert/panel'], offset: [0, 0, -140] }] }],
    ]);
    const expectedOrder = ['base-a', 'base-b', 'nightstand', 'details', 'insert', 'support', 'top', 'fastener', 'pull'];
    const seen: string[] = [];
    let launched = 0;
    const ctx = context(async (request, stage, recovery) => {
      expect(request.deadline).toBe(ctx.deadline);
      expect(request.session).toBe(ctx.session);
      expect(request.modelId).toBe(input.modelId);
      expect(stage).toBe('planning');
      expect(recovery).toBe('retry');
      const content = userContent(request);
      expect(content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(brief) });
      expect(content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(input.history[0].text) });
      if (!launched++) {
        expect(request.forceTool).toBe(plan);
        expect(content.filter(item => item.type === 'image_url').map(item => item.image_url.url)).toEqual([
          'data:image/jpeg;base64,YWJj', 'data:image/jpeg;base64,ZGVm', 'data:image/png;base64,Z2hp',
        ]);
        return reply(plan, { manifest: { name: 'Компоновка', nodes, assumptions: ['Корпуса глубиной 540 мм для эскиза.'] } });
      }
      expect(request.forceTool).toBe(part);
      const id = expectedOrder[seen.length];
      seen.push(id);
      const prompt = (request.messages[0] as { content: string }).content;
      expect(prompt).toContain(`узел ${id} (`);
      const schema = request.tools[0] as { function: { parameters: { properties: { node: { properties: { id: { const?: string } } } } } } };
      expect(schema.function.parameters.properties.node.properties.id.const).toBe(id);
      if (id === 'base-a' || id === 'insert') {
        expect(content.filter(item => item.type === 'image_url')).toEqual([{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,ZGVm' } }]);
        expect(content[1]).toMatchObject({ type: 'text', text: expect.stringContaining('Изображение 2') });
      } else if (id === 'base-b') {
        expect(content.filter(item => item.type === 'image_url').map(item => item.image_url.url)).toEqual([
          'data:image/jpeg;base64,YWJj', 'data:image/png;base64,Z2hp',
        ]);
      } else expect(content.filter(item => item.type === 'image_url')).toHaveLength(0);
      if (id === 'pull') {
        expect(prompt).toContain('Заявленные связи этого узла: ["details"]');
        expect(prompt).toContain('"id":"insert/panel"');
      }
      return reply(part, { node: data.get(id), ...(id === 'insert' && { assumptions: ['Вставка высотой 220 мм для эскиза.'] }) });
    });
    const result = await buildInParts(input, brief, ctx);
    expect(seen).toEqual(expectedOrder);
    expect(result.kind).toBe('propose');
    if (result.kind !== 'propose') throw Error('Ведомость заведомо полная.');
    expect(result.spec.modules.map(item => item.id)).toEqual(['base-a', 'base-b']);
    expect(result.spec.assemblies?.map(item => item.id)).toEqual(['nightstand']);
    expect(result.spec.groups?.map(item => item.id)).toEqual(['details']);
    expect(result.spec.panels.map(item => item.id)).toEqual(['insert']);
    expect(result.spec.solids?.map(item => item.id)).toEqual(['support']);
    expect(result.spec.sharedRuns?.map(item => item.id)).toEqual(['top']);
    expect(result.spec.fittings?.map(item => item.id)).toEqual(['fastener']);
    expect(result.spec.motions?.map(item => item.id)).toEqual(['pull']);
    expect(result.spec.assumptions).toHaveLength(2);
    expect(compileScene(result.spec).motions?.some(item => item.id === 'pull')).toBe(true);
  });

  it('передаёт единственное фото в каждый узел, если манифест не указал номера', async () => {
    const once = { ...input, images: [input.images[0]] };
    const call = vi.fn<StepCall>().mockResolvedValueOnce(reply(plan, { manifest: oneNode }))
      .mockResolvedValueOnce(reply(part, { node: { id: 'main', name: 'Корпус', width: 600, height: 700, depth: 400 } }));
    expect((await buildInParts(once, undefined, context(call))).kind).toBe('propose');
    expect(userContent(call.mock.calls[1][0]).at(-1)).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,YWJj' } });
  });

  it.each([
    [{ ...oneNode, nodes: [...oneNode.nodes, ...oneNode.nodes] }, /повторяется идентификатор/],
    [{ ...oneNode, nodes: [{ ...oneNode.nodes[0], relatedIds: ['missing'] }] }, /неизвестный связанный узел/],
    [{ ...oneNode, nodes: [{ ...oneNode.nodes[0], images: [4] }] }, /отсутствующее изображение/],
  ])('отвергает недействительную ведомость до раскрытия деталей', async (manifest, message) => {
    const call = vi.fn<StepCall>().mockResolvedValue(reply(plan, { manifest }));
    await expect(buildInParts(input, brief, context(call))).rejects.toThrow(message);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('отвергает подмену id, лишние свойства и несовпадающий вызов', async () => {
    const valid = { id: 'main', name: 'Корпус', width: 600, height: 700, depth: 400 };
    for (const invalid of [
      reply(part, { node: { ...valid, id: 'elsewhere' } }),
      reply(part, { node: valid, extra: [valid] }),
      reply('another-tool', { node: valid }),
    ]) {
      const call = vi.fn<StepCall>().mockResolvedValueOnce(reply(plan, { manifest: oneNode })).mockResolvedValueOnce(invalid);
      await expect(buildInParts(input, brief, context(call))).rejects.toThrow(/этапа «main»/);
      expect(call).toHaveBeenCalledTimes(2);
    }
  });

  it('возвращает короткое уточнение даже на этапе узла и не выдаёт незавершённую конструкцию', async () => {
    const call = vi.fn<StepCall>().mockResolvedValueOnce(reply(plan, { manifest: oneNode }))
      .mockResolvedValueOnce(reply(part, { clarification: 'Укажите ширину проёма.' }));
    const result = await buildInParts(input, undefined, context(call));
    expect(result).toEqual({ kind: 'clarify', text: 'Укажите ширину проёма.' });
  });

  it('выполняет общую геометрическую проверку и не возвращает пересекающиеся корпуса', async () => {
    const nodes = [...oneNode.nodes, { kind: 'module', id: 'second', label: 'Другой корпус' }];
    const call = vi.fn<StepCall>().mockResolvedValueOnce(reply(plan, { manifest: { ...oneNode, nodes } }))
      .mockResolvedValueOnce(reply(part, { node: { id: 'main', name: 'Корпус', width: 600, height: 700, depth: 400 } }))
      .mockResolvedValueOnce(reply(part, { node: { id: 'second', name: 'Другой корпус', width: 600, height: 700, depth: 400 } }));
    await expect(buildInParts(input, brief, context(call))).rejects.toThrow(/Пересекаются корпуса/);
  });

  it('передаёт последующий лимит вывода и останавливается по дедлайну или при существующей редакции', async () => {
    const limit = modelError('PROVIDER_OUTPUT_LIMIT', 'Ответ модели прерван по лимиту вывода.');
    const call = vi.fn<StepCall>().mockResolvedValueOnce(reply(plan, { manifest: oneNode })).mockRejectedValueOnce(limit);
    await expect(buildInParts(input, brief, context(call))).rejects.toBe(limit);
    const noCalls = vi.fn<StepCall>();
    await expect(buildInParts(input, brief, { ...context(noCalls), deadline: Date.now() - 1 })).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    const current = webSpecSchema.parse({ version: 1, name: 'Существующее изделие' });
    await expect(buildInParts({ ...input, current }, brief, context(noCalls))).rejects.toThrow(/для первой редакции/);
    expect(noCalls).not.toHaveBeenCalled();
  });

  it('на явном повторе восстанавливает проверенные узлы при переносе тех же фотографий в историю', async () => {
    const original: WebTurnInput = {
      ...input, text: 'Построй два корпуса рядом.', history: [], sessionId: 'chunked-repeat-cache-test',
      images: input.images.map(image => ({ ...image, source: 'current' })),
    };
    const retry = resolveRetry({ ...original, text: 'попробуй снова', history: [{ role: 'user', text: original.text }],
      images: original.images.map(image => ({ ...image, source: 'project' })) });
    const second = { kind: 'module', id: 'second', label: 'Соседний корпус', images: [2] };
    const model = { ...oneNode, nodes: [...oneNode.nodes, second] };
    const limit = modelError('PROVIDER_OUTPUT_LIMIT', 'Узел не уместился.');
    const firstCall = vi.fn<StepCall>().mockResolvedValueOnce(reply(plan, { manifest: model }))
      .mockResolvedValueOnce(reply(part, { node: { id: 'main', name: 'Корпус', width: 600, height: 700, depth: 400 } }))
      .mockRejectedValueOnce(limit);
    await expect(buildInParts(original, brief, { ...context(firstCall), cache: makeValidatedStepCache(original, false) })).rejects.toBe(limit);

    const nextCall = vi.fn<StepCall>().mockResolvedValueOnce(reply(part, {
      node: { id: 'second', name: 'Соседний корпус', x: 600, width: 600, height: 700, depth: 400 },
    }));
    const resumed = await buildInParts(retry, brief, { ...context(nextCall), cache: makeValidatedStepCache(retry, true) });
    expect(nextCall).toHaveBeenCalledTimes(1);
    expect(nextCall.mock.calls[0][0].forceTool).toBe(part);
    expect(resumed.kind).toBe('propose');
    if (resumed.kind !== 'propose') throw Error('Для обоих узлов есть проверенная спецификация.');
    expect(resumed.spec.modules.map(module => module.id)).toEqual(['main', 'second']);

    const freshCall = vi.fn<StepCall>().mockResolvedValueOnce(reply(plan, { clarification: 'Укажите высоту.' }));
    await expect(buildInParts(original, brief, { ...context(freshCall), cache: makeValidatedStepCache(original, false) }))
      .resolves.toEqual({ kind: 'clarify', text: 'Укажите высоту.' });
    expect(freshCall).toHaveBeenCalledTimes(1);
  });

  it('записывает только проверенную ведомость, если ответ узла просит уточнение', async () => {
    const source = { ...input, sessionId: 'chunked-valid-json-test' };
    const cache = makeValidatedStepCache(source, false)!;
    const save = vi.spyOn(cache, 'put');
    const rejected = vi.fn<StepCall>().mockResolvedValueOnce(reply(plan, { manifest: { ...oneNode, nodes: [...oneNode.nodes, ...oneNode.nodes] } }));
    await expect(buildInParts(source, undefined, { ...context(rejected), cache })).rejects.toThrow(/повторяется идентификатор/);
    expect(save).not.toHaveBeenCalled();

    const call = vi.fn<StepCall>().mockResolvedValueOnce({ ...reply(plan, { manifest: oneNode }), content: 'Текст вне инструмента.' })
      .mockResolvedValueOnce(reply(part, { clarification: 'Укажите ширину.' }));
    await expect(buildInParts(source, undefined, { ...context(call), cache })).resolves.toEqual({ kind: 'clarify', text: 'Укажите ширину.' });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][1]).toEqual({ manifest: oneNode });
  });
});
