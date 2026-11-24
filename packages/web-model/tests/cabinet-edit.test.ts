import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileScene } from '../src/scene.js';
import { planWebTurn, type WebTurnInput } from '../src/planner.js';
import { webSpecSchema } from '../src/spec.js';

const { editPrompt } = createRequire(import.meta.url)('../../../scripts/acceptance/fixtures.mjs') as { editPrompt: string };
const cabinet = { id: 'base', name: 'Корпус', width: 600, height: 720, depth: 400, shelves: 1, doors: 2 };
const spec = (shelves = 1) => webSpecSchema.parse({ version: 1, name: 'Шкаф', modules: [{ ...cabinet, shelves }] });
const input = (text = editPrompt, current = spec()): WebTurnInput => ({ text, current, history: [], images: [], sessionId: 'cabinet-edit-test' });

function response(name: string, args: unknown) {
  return Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'tool_calls', message: {
    role: 'assistant', tool_calls: [{ type: 'function', id: 'op', function: { name, arguments: JSON.stringify(args) } }],
  } }] });
}

function mock(...answers: Response[]) {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'fixture');
  const fetch = vi.fn();
  for (const answer of answers) fetch.mockResolvedValueOnce(answer);
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const resize = (width: number, id = 'base') => response('furniture_resize', { id, width });
const change = (params: Record<string, unknown>, id = 'base') => response('furniture_edit_objects', {
  operations: [{ action: 'setParameters', target: { kind: 'module', id }, params }],
});
function actual(result: Awaited<ReturnType<typeof planWebTurn>>, id = 'base') {
  if (result.kind !== 'propose') throw new Error('Ожидалась новая редакция.');
  const scene = compileScene(result.spec);
  const parts = scene.panels.filter(part => part.moduleId === id);
  return { spec: result.spec, parts, width: Math.max(...parts.map(part => part.max[0])) - Math.min(...parts.map(part => part.min[0])),
    height: Math.max(...parts.map(part => part.max[1])) - Math.min(...parts.map(part => part.min[1])),
    shelves: parts.filter(part => part.role === 'shelf').length };
}
const toolsSent = (fetch: ReturnType<typeof mock>) =>
  JSON.parse(fetch.mock.calls[0][1].body).tools.map((tool: { function: { name: string } }) => tool.function.name) as string[];

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Составная правка габаритов и полок', () => {
  it('дополняет пропущенную полку после реальной команды resize и проверяет обе части', async () => {
    const fetch = mock(resize(800));
    const before = spec();
    const result = await planWebTurn(input(editPrompt, before));
    expect(actual(result)).toMatchObject({ width: 800, height: 720, shelves: 2 });
    expect(result.text).toContain('Полок после перерасчёта: 2');
    expect(before.modules[0]).toMatchObject({ width: 600, shelves: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(toolsSent(fetch)).not.toContain('furniture_resize');
    expect(toolsSent(fetch)).toContain('furniture_edit_objects');
  });

  it('принимает уже добавленную полку без повторного инкремента', async () => {
    const fetch = mock(change({ width: 800, shelves: 2 }));
    const result = await planWebTurn(input());
    expect(actual(result)).toMatchObject({ width: 800, height: 720, shelves: 2 });
    expect(result.text).not.toContain('Полок после перерасчёта');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('достраивает пропущенный размер после изменения полок', async () => {
    mock(change({ shelves: 2 }));
    const result = await planWebTurn(input());
    expect(actual(result)).toMatchObject({ width: 800, height: 720, shelves: 2 });
  });

  it('сохраняет число полок и оставляет resize для чистых габаритов', async () => {
    const fetch = mock(resize(800));
    const result = await planWebTurn(input('Измени только ширину корпуса до 800 мм. Число полок сохрани.', spec(2)));
    expect(actual(result)).toMatchObject({ width: 800, shelves: 2 });
    expect(toolsSent(fetch)).toEqual(['furniture_resize']);
  });

  it.each([
    ['Уменьши ширину до 510 мм и убери одну полку.', 3, 510, 2],
    ['Увеличь ширину шкафа до 800 мм и доведи количество полок до трёх.', 2, 800, 3],
    ['Увеличь ширину до 800 мм и сделай ровно четыре внутренние полки.', 2, 800, 4],
    ['Увеличь ширину до 800 мм и добавь вторую общую полку.', 1, 800, 2],
  ])('считает число в русской формулировке %s', async (text, initial, width, shelves) => {
    mock(resize(width));
    expect(actual(await planWebTurn(input(text, spec(initial))))).toMatchObject({ width, shelves });
  });

  it('достраивает полку только в адресном корпусе и сохраняет соседние детали', async () => {
    const before = webSpecSchema.parse({ version: 1, name: 'Два корпуса', modules: [
      { ...cabinet, id: 'left', name: 'Левый шкаф' },
      { ...cabinet, id: 'right', name: 'Правый шкаф', x: 1100 },
    ] });
    const original = compileScene(before);
    mock(resize(800, 'right'));
    const result = await planWebTurn(input('Увеличь ширину шкафа правый шкаф до 800 мм и добавь ещё одну общую полку. Левый шкаф не трогай.', before));
    const after = actual(result, 'right');
    expect(after).toMatchObject({ width: 800, shelves: 2 });
    expect(compileScene(after.spec).panels.filter(part => part.moduleId === 'left'))
      .toEqual(original.panels.filter(part => part.moduleId === 'left'));
  });

  it('просит адрес вместо изменения произвольного корпуса', async () => {
    const before = webSpecSchema.parse({ version: 1, name: 'Два корпуса', modules: [
      { ...cabinet, id: 'left', name: 'Левый шкаф' },
      { ...cabinet, id: 'right', name: 'Правый шкаф', x: 1100 },
    ] });
    const fetch = mock();
    const result = await planWebTurn(input(editPrompt, before));
    expect(result).toMatchObject({ kind: 'clarify', text: expect.stringMatching(/идентификатор/u) });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('не теряет дополнительные операции и сохраняемую высоту при частичном результате', async () => {
    const fetch = mock(change({ width: 800, shelves: 2 }), change({ width: 800, shelves: 2, frontMaterial: 'front-enamel-white' }));
    expect(actual(await planWebTurn(input(editPrompt + ' Поменяй материал фасадов на белую эмаль.'))).spec.modules[0].frontMaterial)
      .toBe('front-enamel-white');
    expect(fetch).toHaveBeenCalledTimes(2);
    mock(change({ width: 800, shelves: 2, height: 900 }), change({ width: 800, shelves: 2 }));
    expect(actual(await planWebTurn(input()))).toMatchObject({ width: 800, shelves: 2, height: 720 });
  });
});
