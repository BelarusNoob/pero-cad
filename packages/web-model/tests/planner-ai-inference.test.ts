import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import { inferPlannerCommands } from '../src/planner-ai-inference.js';
import { buildPlannerScene } from '../src/planner-layout.js';
import type { PlannerSnapshot } from '../src/planner-room-schema.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';
import { modelError } from '../src/spec.js';

const snapshot: PlannerSnapshot = {
  schemaVersion: 1,
  room: {
    widthMm: 5000, depthMm: 2800, heightMm: 2750, wallThicknessMm: 100,
    openings: [{ id: 'existing-opening', kind: 'window', wall: 'diagonal', offsetMm: 1800, widthMm: 900, bottomMm: 1050, heightMm: 850 }],
    wallGraph: {
      vertices: [[0, 0], [3200, 2400], [5000, 0], [1800, -2400]]
        .map(([xMm, zMm], i) => ({ id: 'v-' + i, xMm, zMm })),
      walls: ['diagonal', 'east', 'south', 'west'].map((id, i) => ({ id, startVertexId: 'v-' + i, endVertexId: 'v-' + (i + 1) % 4 })),
    },
  },
  blocks: [{ id: 'selected-chest', templateId: 'chest-five', templateVersion: 1,
    dimensions: { widthMm: 650, heightMm: 1120, depthMm: 470 }, wall: 'diagonal', offsetMm: 600, elevationMm: 0 }],
};
const scene = buildPlannerScene('PRIVATE-PROJECT-NAME', snapshot);
const selectedPart = scene.panels.find(part => part.moduleId === 'selected-chest' && part.role === 'drawer-front')!;
const instruction = 'Увеличь выбранный комод на 20 см по ширине.';
const input = { snapshot, scene, instruction, selection: { blockId: 'selected-chest', partId: selectedPart.id } };
const resize = { kind: 'commands', commands: [{ op: 'block.update', dimensions: { widthMm: 850 } }] };
const reply = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });
const system = (call: ModelCall) => (call.messages[0] as { content: string }).content;

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Разбор ИИ-команд конструктора', () => {
  it('передаёт вопросы, причины выбора и вариант без догадок о размерах', async () => {
    const clarify = { kind: 'clarify', message: 'Уточните размещение шкафа.', questions: [
      { question: 'У какой стены поставить шкаф?', options: [
        { label: 'У задней', description: 'Останется свободен проход к окну.', recommended: true },
        { label: 'У правой', description: 'Шкаф будет ближе ко входу.' },
      ] },
      { question: 'Какой нужен отступ от угла в мм?' },
    ] };
    const invoke = vi.fn(async (_: ModelCall) => reply(clarify));
    await expect(inferPlannerCommands(input, invoke)).resolves.toEqual(clarify);
    expect(system(invoke.mock.calls[0][0])).toContain('questions');
    expect(invoke).toHaveBeenCalledTimes(1);
    for (const questions of [[], Array(4).fill(clarify.questions[0]),
      [{ question: 'Размер?', options: [{ label: '  ', description: 'Пример' }] }],
      [{ question: 'Размер?', commands: resize.commands }]]) {
      await expect(inferPlannerCommands(input, async () => reply({ ...clarify, questions })))
        .rejects.toMatchObject({ code: 'MODEL_INVALID' });
    }
  });

  it('передаёт точные текущие габариты, косую стену, выбранную деталь и версии каталога', async () => {
    const invoke = vi.fn(async (_: ModelCall) => reply(resize));
    await expect(inferPlannerCommands(input, invoke)).resolves.toEqual(resize);
    const [request] = invoke.mock.calls[0];
    expect(request).toMatchObject({ stage: 'planning', tools: [], jsonObject: true, retryConnection: false,
      outputValidator: { operation: 'planner_commands' } });
    expect(request.messages).toEqual([{ role: 'system', content: expect.any(String) }, { role: 'user', content: instruction }]);
    expect(system(request)).toContain('"widthMm":650');
    expect(system(request)).toContain('"lengthMm":4000');
    expect(system(request)).toContain('"wall":"diagonal"');
    expect(system(request)).toContain('"id":"existing-opening"');
    expect(system(request)).toContain('"id":"wardrobe-mirror"');
    expect(system(request)).toContain('"id":"base-door"');
    expect(system(request)).toContain('"partId":"' + selectedPart.id + '"');
    expect(JSON.stringify(request)).not.toContain('PRIVATE-PROJECT-NAME');
    expect(system(request)).not.toContain('"contours"');
    expect(request.outputValidator?.validate(reply(resize))).toBe(true);
    expect(snapshot.blocks![0].dimensions.widthMm).toBe(650);
  });

  it('сохраняет точные размеры проёма и полные размеры плеч кухни из ответа', async () => {
    const answer = { kind: 'commands', commands: [
      { op: 'room', widthMm: 4000, depthMm: 2800 },
      { op: 'opening.add', kind: 'door', wall: 'front', offsetMm: 137.5, widthMm: 812, heightMm: 2090 },
      { op: 'block.add', templateId: 'wardrobe-mirror', wall: 'left', offsetMm: 260, dimensions: { widthMm: 735 } },
      { op: 'kitchen', intent: { shape: 'corner', lowerHeightMm: 910, lowerDepthMm: 615, legs: [
        { wall: 'back', lengthMm: 2837.5, roles: [{ templateId: 'sink-base', widthMm: 800 }] },
        { wall: 'right', lengthMm: 2110, roles: [{ templateId: 'base-door' }] },
      ] } },
    ] };
    await expect(inferPlannerCommands(input, async () => ({ role: 'assistant', content: '```json\n' + JSON.stringify(answer) + '\n```' })))
      .resolves.toEqual(answer);
  });

  it('оставляет в контексте подходящий декор по артикулу и проверяет выбранный ID', async () => {
    const target = { id: 'facade-special-oak', name: 'Дуб Галифакс', code: 'H1180 ST37' };
    const decorations = [...Array.from({ length: 300 }, (_, i) => ({ id: `facade-other-${i}`, name: 'Другой цвет ' + i })), target];
    const answer = { kind: 'commands', commands: [{ op: 'decor', decorId: target.id }] };
    const invoke = vi.fn(async (_: ModelCall) => reply(answer));
    await expect(inferPlannerCommands({ ...input, instruction: 'Поставь декор H1180 ST37 на выбранный фасад.', decorations }, invoke))
      .resolves.toEqual(answer);
    expect(system(invoke.mock.calls[0][0])).toContain('"id":"facade-special-oak"');
    expect(system(invoke.mock.calls[0][0])).not.toContain('"id":"facade-other-299"');
    expect(JSON.parse(system(invoke.mock.calls[0][0]).split('\nСохранённая редакция\n')[1]).decorations).toHaveLength(24);
    expect(invoke.mock.calls[0][0].outputValidator?.validate(reply({ kind: 'commands', commands: [
      { op: 'decor', decorId: 'facade-made-up-decor' },
    ] }))).toBe(false);
  });

  it('ограничивает список деталей и сохраняет ссылку только на реально выбранный объект', async () => {
    const panels = [...scene.panels, ...Array.from({ length: 60 }, (_, i) => ({ ...selectedPart, id: 'alternate-' + i }))];
    const invoke = vi.fn(async (_: ModelCall) => reply({ kind: 'clarify', message: 'Уточните размер блока.' }));
    await inferPlannerCommands({ ...input, scene: { ...scene, panels }, selection: { partId: selectedPart.id } }, invoke);
    const context = JSON.parse(system(invoke.mock.calls[0][0]).split('\nСохранённая редакция\n')[1]);
    expect(context.selection).toEqual({ partId: selectedPart.id });
    expect(context.parts).toHaveLength(32);
    expect(context.parts[0]).toMatchObject({ id: selectedPart.id, moduleId: 'selected-chest', editableDecor: true });
    expect(context.room).toMatchObject({ rectangular: false, closed: true });
    expect(context.room.contour).toHaveLength(4);
  });

  it('принимает короткое русское уточнение и отвергает посторонние свойства, вызовы и второй JSON', async () => {
    const clarification = { kind: 'clarify', message: 'У какой стены поставить шкаф?' };
    await expect(inferPlannerCommands(input, async () => reply({ ...clarification, message: ` ${clarification.message} ` })))
      .resolves.toEqual(clarification);
    for (const bad of [
      reply({ ...resize, scene }),
      reply({ kind: 'commands', commands: [] }),
      reply({ kind: 'commands', commands: [{ op: 'block.update', dimensions: { widthMm: '850' } }] }),
      reply({ kind: 'commands', commands: [{ op: 'deleteProject' }] }),
      reply({ kind: 'commands', commands: [{ op: 'decor', partId: 'a', blockId: 'b', decorId: null }] }),
      { ...reply(resize), tool_calls: [{ id: 'call', type: 'function', function: { name: 'write', arguments: '{}' } }] },
      { ...reply(resize), content: JSON.stringify(resize) + '\n{}' },
    ]) {
      await expect(inferPlannerCommands(input, async () => bad)).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    }
  });

  it('отменяет устаревший ответ и сохраняет действительную ошибку провайдера', async () => {
    const controller = new AbortController();
    const invoke = vi.fn(async () => { controller.abort(); return reply(resize); });
    await expect(inferPlannerCommands({ ...input, signal: controller.signal }, invoke)).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' });
    await expect(inferPlannerCommands({ ...input, signal: controller.signal }, invoke)).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' });
    expect(invoke).toHaveBeenCalledOnce();
    const timeout = modelError('PROVIDER_TIMEOUT', 'Провайдер не ответил вовремя.');
    await expect(inferPlannerCommands(input, async () => { throw timeout; })).rejects.toBe(timeout);
  });

  it('использует собственный receipt planner_commands на штатном транспортном пути', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'planner-commands-wire-fixture');
    const fetch = vi.fn(async (_url: string, options?: RequestInit) => {
      const body = JSON.parse(String(options?.body));
      expect(body).toMatchObject({ model: 'glm-5.3-flash', tools: [], response_format: { type: 'json_object' } });
      expect(body.messages[1]).toEqual({ role: 'user', content: instruction });
      return Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: 'stop', message: reply(resize) }] });
    });
    vi.stubGlobal('fetch', fetch);
    const receipts: ProviderCallReceipt[] = [];
    await expect(withProviderReceipts(async receipt => { receipts.push(receipt); }, () => inferPlannerCommands(input))).resolves.toEqual(resize);
    expect(fetch).toHaveBeenCalledOnce();
    expect(receipts.at(-1)).toMatchObject({ providerId: 'opencode-go', stage: 'planning', status: 'completed',
      operation: 'planner_commands', validation: 'command-validated' });
  });
});
