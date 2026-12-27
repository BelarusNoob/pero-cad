import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { actualMeasurements } from './approval3d-requirements.js';
import { WebError } from './types.js';

const text = (limit: number) => z.string().trim().max(limit).regex(/^[^\0\uD800-\uDFFF]*$/u);
const mm = z.number().finite().positive();
const count = z.number().int().min(0).max(32);
const measurements = z.object({
  width: mm, height: mm, depth: mm, drawers: count, doors: count,
  drawerDirection: z.enum(['front', 'left', 'right', 'mixed']).optional(),
}).strict();
const details = z.object({
  panels: text(1200), hardware: text(1200), connections: text(1200), drilling: text(1200),
}).partial().strict();

const common = z.object({
  expectedDecisionId: z.string().trim().uuid().toLowerCase().nullable(),
  measurements: measurements.optional(),
  order: text(100),
  confirmed: z.boolean(),
  comment: text(1000).optional(),
}).strict();

const fields = z.discriminatedUnion('mode', [
  common.extend({ mode: z.literal('parameters'), details: details.optional() }),
  common.extend({
    mode: z.literal('reference'),
    referenceSha256: z.string().trim().regex(/^[a-f0-9]{64}$/u).optional(),
    material: z.object({ uid: z.number().int().positive().safe(), expected: text(240).min(1) }).strict().optional(),
  }),
]);

export type EngineeringInput = z.infer<typeof fields>;
export type EngineeringDecision = ReturnType<typeof prepareDecision>;

export function parseEngineering(body: string) {
  // JSON.parse оставляет только последнее значение повторного поля. Считаем ключи
  // в исходном JSON и после разбора. Как и в CLI, проверяем UID до округления.
  let input: unknown;
  let keys = 0;
  try {
    input = JSON.parse(body, (key, value: unknown, context?: { source?: string }) => {
      if (key === '__proto__' || key === 'constructor') throw new Error();
      if (key === 'uid' && !/^[1-9]\d*$/u.test(context?.source ?? '')) throw new Error();
      if (value && typeof value === 'object') keys += Object.keys(value).length;
      return value;
    });
    const tokens = body.match(/"(?:\\.|[^"\\])*"\s*:?/gu) ?? [];
    if (tokens.filter(token => token.endsWith(':')).length !== keys) throw new Error();
  } catch {
    throw new WebError(400, 'Проверьте формат JSON, повторяющиеся поля и UID панели.');
  }
  const result = fields.safeParse(input);
  if (!result.success) throw new WebError(400, 'Проверьте поля инженерного решения.');
  return result.data;
}

export function prepareDecision({ expectedDecisionId, ...decision }: EngineeringInput, scene: ApprovalScene) {
  const questions = [];
  if (!decision.order) questions.push('К какому заказу относится редакция?');
  if (!decision.measurements) questions.push('Проверены ли габариты, число ящиков, створок и их ход?');
  else if (!isDeepStrictEqual(decision.measurements, actualMeasurements(scene)))
    throw new WebError(422, 'Замеры или открывание не совпадают с сохранённой редакцией.');
  if (decision.mode === 'reference') {
    if (!decision.referenceSha256) questions.push('Какой файл B3D выбран эталоном этой редакции?');
  } else {
    if (!decision.details?.panels) questions.push('Какие нужны панели, кромки и наполнение?');
    if (!decision.details?.hardware) questions.push('Какие нужны фурнитура, навеска и ход?');
    if (!decision.details?.connections) questions.push('Какие крепления и соединения предусмотрены?');
    if (!decision.details?.drilling) questions.push('Какая схема присадки согласована?');
  }
  if (decision.confirmed && questions.length) throw new WebError(422, 'Уточните данные перед подтверждением.');
  if (!decision.confirmed) questions.push('Подтверждаете решение для этой редакции?');
  return { ...decision, questions };
}
