import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { plannerClarification, questionInstructions, type PlannerClarification } from './clarification.js';
import { callModel } from './go.js';
import type { ProviderMessage } from './go.js';
import { inferenceCancelled } from './inference-watchdog.js';
import { plannerTemplates } from './planner-catalog.js';
import type { PlannerDimensions } from './planner-catalog-types.js';
import { buildPlannerScene, plannerBlocksSchema } from './planner-layout.js';
import type { PlannerBlockInstance } from './planner-layout-types.js';
import { sum } from './planner-room-schema.js';
import type { PlannerSnapshot } from './planner-room-schema.js';
import { parseProviderJson } from './provider-json.js';
import { modelError } from './spec.js';

export type PlannerResizeInput = {
  projectName: string;
  snapshot: PlannerSnapshot;
  blockId: string;
  instruction: string;
  signal?: AbortSignal;
};

export type PlannerResizeAnswer =
  | { kind: 'resize'; blockId: string; before: PlannerDimensions; after: PlannerDimensions; blocks: PlannerBlockInstance[] }
  | PlannerClarification;

const dimensionKeys = ['widthMm', 'heightMm', 'depthMm'] as const;
const operation = 'planner_resize';
const deadlineMs = 45_000;

const change = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('set'), mm: z.number().finite().positive() }).strict(),
  z.object({ mode: z.literal('delta'), mm: z.number().finite() }).strict(),
]);
const modelAnswer = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('resize'),
    dimensions: z.object({ widthMm: change.optional(), heightMm: change.optional(), depthMm: change.optional() })
      .strict().refine(value => dimensionKeys.some(key => value[key] !== undefined)),
  }).strict(),
  plannerClarification.extend({ message: z.string().trim().min(1).max(300) }),
]);

const resizeInstructions = [
  questionInstructions,
  'Помоги изменить размеры одного выбранного кухонного блока. Пользователь уже выбрал блок в интерфейсе.',
  'Допустимы только явно запрошенные ширина (widthMm), высота (heightMm) и глубина (depthMm) блока.',
  'Отличай изменение высоты от поднимания блока и изменение глубины от его перемещения.',
  'Переводи указанные миллиметры, сантиметры и метры в миллиметры. Для конечного размера используй mode=set.',
  'Для изменения на заданную величину используй mode=delta со знаком. Опирайся на переданные текущие размеры.',
  'Если неясны ось, величина или единица, либо просьба меняет положение, материал, другой блок или помещение, задай короткий уточняющий вопрос по-русски.',
  'Учитывай допустимые границы. Если указанное изменение выходит за них, задай уточняющий вопрос.',
  'Не подставляй предположительные значения и не включай в ответ размеры, которых пользователь не просил изменить.',
  'Верни только один JSON-объект. Пример изменения: {"kind":"resize","dimensions":{"widthMm":{"mode":"delta","mm":200}}}.',
  'Пример уточнения: {"kind":"clarify","message":"На сколько миллиметров изменить ширину?"}.',
  'Не добавляй свойства вне этих форматов.',
].join('\n');

function readAnswer(response: ProviderMessage) {
  if (response.role !== 'assistant' ||
      response.tool_calls && (!Array.isArray(response.tool_calls) || response.tool_calls.length)) return;
  try {
    const parsed = modelAnswer.safeParse(parseProviderJson(response.content));
    if (parsed.success) return parsed.data;
  } catch {
    // Учитываем только полный JSON нужной формы.
  }
}

function invalidAnswer() {
  return modelError('MODEL_INVALID', 'Модель вернула недопустимое изменение размеров блока.');
}

export async function proposePlannerResize(input: PlannerResizeInput,
  invoke: typeof callModel = callModel): Promise<PlannerResizeAnswer> {
  const { snapshot, blockId, signal } = input;
  if (signal?.aborted) throw inferenceCancelled();
  const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
  if (!instruction) throw modelError('MODEL_INVALID', 'Опишите, как изменить размеры выбранного блока.');
  const blocks = snapshot.blocks ?? [];
  if (snapshot.schemaVersion !== 1 || !plannerBlocksSchema.safeParse(blocks).success)
    throw modelError('MODEL_INVALID', 'Сохранённая расстановка мебели содержит недопустимые блоки.');
  const block = blocks.find(item => item.id === blockId);
  if (!block) throw modelError('MODEL_INVALID', 'Выбранного блока нет в сохранённой редакции кухни.');
  const template = plannerTemplates.find(item => item.id === block.templateId && item.version === block.templateVersion);
  if (!template) throw modelError('MODEL_INVALID', 'В каталоге нет выбранной версии блока.');

  const before = { ...block.dimensions };
  const constraints = JSON.stringify({ current: before, min: template.min, max: template.max });
  let response: ProviderMessage;
  try {
    response = await invoke({
      session: randomUUID(), deadline: Date.now() + deadlineMs, stage: 'planning',
      tools: [], jsonObject: true, retryConnection: false, ...(signal && { signal }),
      outputValidator: { operation, validate: message => Boolean(readAnswer(message)) },
      messages: [
        { role: 'system', content: resizeInstructions + '\nРазмеры и ограничения в миллиметрах:\n' + constraints },
        { role: 'user', content: instruction },
      ],
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID') throw invalidAnswer();
    throw error;
  }
  if (signal?.aborted) throw inferenceCancelled();
  const proposed = readAnswer(response);
  if (!proposed) throw invalidAnswer();
  if (proposed.kind === 'clarify') return proposed;

  const after = { ...before };
  for (const axis of dimensionKeys) {
    const adjustment = proposed.dimensions[axis];
    if (!adjustment) continue;
    after[axis] = adjustment.mode === 'set' ? adjustment.mm : sum(before[axis], adjustment.mm);
  }
  if (dimensionKeys.every(axis => after[axis] === before[axis]))
    return { kind: 'clarify', message: 'Размеры не изменились. Уточните новый размер или величину изменения.' };

  const changed = blocks.map(item => item.id === blockId ? { ...item, dimensions: after } : item);
  buildPlannerScene(input.projectName, { ...snapshot, blocks: changed });
  return { kind: 'resize', blockId, before, after, blocks: changed };
}
