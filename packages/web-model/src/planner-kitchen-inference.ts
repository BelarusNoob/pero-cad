import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { callModel, type ProviderMessage } from './go.js';
import { inferenceCancelled } from './inference-watchdog.js';
import { plannerTemplates } from './planner-catalog.js';
import { plannerKitchenIntentSchema, type PlannerKitchenIntent } from './planner-kitchen-contract.js';
import { plannerRoomSchema, type PlannerRoom } from './planner-room-schema.js';
import { parseProviderJson } from './provider-json.js';
import { modelError } from './spec.js';

export type PlannerKitchenInferenceInput = { room: PlannerRoom; instruction: string; signal?: AbortSignal };
export type PlannerKitchenAnswer =
  | { kind: 'kitchen'; layout: PlannerKitchenIntent }
  | { kind: 'clarify'; message: string };

const operation = 'planner_kitchen';
const deadlineMs = 45_000;
const modelAnswer = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('kitchen'), layout: plannerKitchenIntentSchema }).strict(),
  z.object({ kind: z.literal('clarify'), message: z.string().trim().min(1).max(300).regex(/[а-яё]/iu) }).strict(),
]).refine(answer => answer.kind === 'clarify' || answer.layout.shape === 'straight' ||
  answer.layout.legs.every(leg => leg.offsetMm === undefined));

const catalog = JSON.stringify(plannerTemplates.map(({ id, name, group, min, max }) => ({ id, name, group, min, max })));
const instructions = [
  'Преобразуй просьбу пользователя в задание для параметрического конструктора кухни. Поддерживаются прямая (straight) и Г-образная (corner) кухни из каталога.',
  'Используй внутренние размеры сохранённой комнаты и проёмы. Ширина комнаты — длина стен back (задней) и front (передней), глубина — длина left (левой) и right (правой).',
  'Смещение offsetMm для проёмов и прямого ряда отсчитывается вдоль стены: back слева направо, left спереди назад, right сзади вперёд, front справа налево.',
  'Сохраняй заданные форму, стены, размеры и назначение модулей. Переводи миллиметры, сантиметры и метры в миллиметры. Для одной явно названной стены без указания формы выбирай straight.',
  'lengthMm — полная запрошенная длина ряда вдоль стены. Если длина отсутствует, используй свободный габарит только по просьбе занять доступную стену или её свободную часть, учитывая проёмы. В остальных случаях уточни длину.',
  'Для straight передай одну стену. Указывай offsetMm только при явно заданном отступе. При свободном выборе положения это поле опусти.',
  'Для corner передай две смежные стены: более длинное плечо первым, второе соседнее. Оба lengthMm измеряются полностью от общего угла. Глубину первого ряда не вычитай из длины второго: конструктор сам зарезервирует её.',
  'Для corner опусти offsetMm на обеих стенах и перечисли роли каждой стены от общего угла наружу. Начинай первое плечо обычным нижним блоком (base-door, base-drawers, sink-base или appliance-base), затем ставь добор или пенал, если они нужны.',
  'В roles указывай нужные типы из каталога, сохраняя известный порядок. Передавай widthMm только если пользователь явно задал ширину конкретного блока. Без ширины конструктор подберёт размеры и при необходимости добавит обычные нижние шкафы.',
  'По умолчанию высота нижнего ряда 900 мм и глубина 620 мм. Передавай lowerHeightMm и lowerDepthMm лишь при явно заданных соответствующих размерах нижнего ряда.',
  'Навесные шкафы задаются числом upperCount от 0 до 6 на нужной стене, отдельно от roles. Используй upperCount, когда пользователь попросил навесные шкафы; если обязательное число или стена двусмысленны, уточни.',
  'При противоречии размеров, неоднозначной стене, нехватке данных или неподдерживаемой форме задай короткий уточняющий вопрос по-русски. Помещение и проёмы являются исходными условиями.',
  'Верни ровно один JSON-объект. Пример кухни: {"kind":"kitchen","layout":{"shape":"straight","legs":[{"wall":"back","lengthMm":2100,"roles":[{"templateId":"sink-base"},{"templateId":"base-drawers"}]}]}}.',
  'Пример уточнения: {"kind":"clarify","message":"Какой длины должна быть кухня вдоль задней стены?"}. Не добавляй свойства вне заданного формата.',
].join('\n');

function readAnswer(response: ProviderMessage): PlannerKitchenAnswer | undefined {
  if (response.role !== 'assistant' ||
      response.tool_calls && (!Array.isArray(response.tool_calls) || response.tool_calls.length)) return;
  try {
    const parsed = modelAnswer.safeParse(parseProviderJson(response.content));
    if (parsed.success) return parsed.data;
  } catch {
    // Провайдер должен вернуть один полный JSON нужной формы.
  }
}

function invalidAnswer() {
  return modelError('MODEL_INVALID', 'Модель вернула недопустимое предложение кухни.');
}

export async function inferPlannerKitchen(input: PlannerKitchenInferenceInput,
  invoke: typeof callModel = callModel): Promise<PlannerKitchenAnswer> {
  const { signal } = input;
  if (signal?.aborted) throw inferenceCancelled();
  const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
  if (!instruction) throw modelError('MODEL_INVALID', 'Опишите, какую кухню нужно спроектировать.');
  const room = plannerRoomSchema.safeParse(input.room);
  if (!room.success) throw modelError('MODEL_INVALID', 'Проверьте размеры комнаты и положение проёмов.');
  const { widthMm, depthMm, heightMm, openings } = room.data;
  const geometry = JSON.stringify({ widthMm, depthMm, heightMm,
    openings: openings.map(({ kind, wall, offsetMm, widthMm, bottomMm, heightMm }) =>
      ({ kind, wall, offsetMm, widthMm, bottomMm, heightMm })),
  });

  let response: ProviderMessage;
  try {
    response = await invoke({
      session: randomUUID(), deadline: Date.now() + deadlineMs, stage: 'planning',
      tools: [], jsonObject: true, retryConnection: false, ...(signal && { signal }),
      outputValidator: { operation, validate: message => Boolean(readAnswer(message)) },
      messages: [
        { role: 'system', content: instructions + '\nКомната в миллиметрах:\n' + geometry + '\nКаталог:\n' + catalog },
        { role: 'user', content: instruction },
      ],
    });
  } catch (error) {
    if (signal?.aborted) throw inferenceCancelled();
    if (error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID') throw invalidAnswer();
    throw error;
  }
  if (signal?.aborted) throw inferenceCancelled();
  const answer = readAnswer(response);
  if (!answer) throw invalidAnswer();
  return answer;
}
