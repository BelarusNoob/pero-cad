import { z } from 'zod';
import { readConstructionInstructions } from './construction-evidence.js';
import type { DrawingFacadeEvidence } from './fast-drawing-facades.js';
import type { FastPerception } from './fast-perception.js';
import type { FastSources } from './fast-sources.js';
import type { ModelCall, ProviderMessage } from './go.js';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import { isProviderError } from './model-limit.js';
import { furnitureTool, readStep, type StepContext } from './model-steps.js';
import type { WebTurnInput } from './planner.js';
import { describeObservationRejection, markObservationRejection, rememberReceiptValidator } from './provider-receipt.js';
import { parseProviderJson } from './provider-json.js';
import { imageContent } from './reference-context.js';
import { modelError } from './spec.js';
import { specifiedStorageInventory } from './storage-inventory.js';
import { storageOrder } from './storage-order.js';

const operation = 'furniture_perceive_casework';
const verdict = z.object({ doors: z.number().int().positive() }).strict();
type Source = FastPerception['sources'][number];

/** The compact reader is safe only when no other image supplies unrecorded geometry or product facts. */
export function compactDrawingSources(input: WebTurnInput, sources: FastSources, proof: DrawingFacadeEvidence): Source[] | undefined {
  if (input.modelId && input.modelId !== DEFAULT_WEB_MODEL) return;
  const views = sources.views;
  if (views.length > 1 || views.some(view => view.image !== proof.image || (view.columns?.length ?? 0) > 1 || view.topBox ||
    (view.shells?.length ?? 0) > 1 || view.columns?.some(column => column.rodLevelsMm?.length))) return;

  const readings = sources.notes.filter(note => note.transcribed && !note.needsOriginal);
  const cards = readings.filter(note => note.role === 'specification');
  const written = [input.text, ...cards.flatMap(card => card.requirements)].join('\n');
  const construction = readConstructionInstructions(written);
  const inventory = specifiedStorageInventory(input.text, cards);
  if (construction.frontCorners || construction.pocket || construction.pulls.length || construction.mounting?.support === 'legs' ||
      inventory.drawers || inventory.flaps || inventory.rods || inventory.mirrors || inventory.wallMirrors || inventory.hooks ||
      written.split(/[.!?;\n]/u).some(line => !/^\s*(?:без|не\s+(?:добавляй|нуж|треб|предусмотр))/iu.test(line) &&
        /ручк|подсветк|светодиод|зеркал|откидн|выдвижн|ниш[аеуы]|банкетк|реечн|антресол|перегород|створк\p{L}*\s+слева|створк\p{L}*\s+справа/iu.test(line))) return;

  const order = storageOrder(input.text, readings);
  if (cards.length > 1 || cards.length && (!order.boardMaterial || !order.frontMaterial || !order.backMaterial || inventory.shelves === undefined)) return;
  const named = input.images.map((_, index): Source | undefined => {
    const image = index + 1;
    if (image === proof.image) return { image, role: 'drawing' };
    if (cards.some(card => card.image === image)) return { image, role: 'specification' };
    if (sources.roles[index] === 'detail' && readings.some(note => note.image === image && note.role === 'detail' &&
      note.subject === 'Подписанный образец отделки')) return { image, role: 'detail' };
  });
  if (named.every((source): source is Source => source !== undefined)) return named;
}

export async function perceiveDrawingCasework(input: WebTurnInput, sources: FastSources, proof: DrawingFacadeEvidence,
  roles: Source[], ctx: StepContext): Promise<FastPerception> {
  const expected = proof.leaves.length;
  const agrees = (raw: unknown) => {
    const reading = verdict.safeParse(raw);
    return reading.success && reading.data.doors === expected;
  };
  const mismatch = () => modelError('MODEL_INVALID', 'Не удалось подтвердить число распашных створок на фасадном чертеже №' + proof.image + '.');
  const validate = (reply: ProviderMessage, tool: boolean) => {
    let raw: unknown;
    try {
      raw = tool ? readStep(reply, operation, z.unknown()) : parseProviderJson(reply.content);
    } catch (error) { throw markObservationRejection(mismatch(), describeObservationRejection(error)); }
    const result = verdict.safeParse(raw);
    if (!result.success) {
      const doors = result.error.issues.some(issue => issue.path.length === 1 && issue.path[0] === 'doors');
      throw markObservationRejection(mismatch(), doors ? { rejectionKind: 'invalid-field', schemaPath: 'doors' } :
        { rejectionKind: 'invalid-observation' });
    }
    if (result.data.doors !== expected)
      throw markObservationRejection(mismatch(), { rejectionKind: 'count-mismatch', schemaPath: 'doors' });
    return true;
  };
  const size = sources.sizes[proof.image - 1];
  const observation = 'На фронтальном эскизе посчитай отдельные поля распашных фасадов слева направо. ' +
    'Смотри на вертикальные швы между полотнами. Наружную раму, обводку и тень не считай. ';
  const observed = { role: 'user', content: [{ type: 'text', text: 'Исходный чертёж №' + proof.image +
    ', холст ' + size.width + ' × ' + size.height + ' пикселей.' }, imageContent(input.images[proof.image - 1])] };
  const request: ModelCall = { session: ctx.session, deadline: ctx.deadline, retryConnection: false, jsonObject: true,
    tools: [], outputValidator: { operation, validate: reply => validate(reply, false) },
    messages: [{ role: 'system', content: observation + 'Ответь одним JSON-объектом с единственным ключом "doors" (целое число).' }, observed] };
  ctx.report?.({ stage: 'reference', title: 'Сверяю число распашных створок на фасадном чертеже' });
  try {
    validate(await ctx.call(request, 'reference', 'split'), false);
  } catch (error) {
    if (!isProviderError(error) || !['MODEL_INVALID', 'PROVIDER_OUTPUT_LIMIT'].includes(error.code) || ctx.deadline - Date.now() < 8000) throw error;
    const tool = furnitureTool(operation, 'Записать фактическое число створок на исходном фасадном чертеже.', verdict);
    // Compare the receipt to measured geometry without telling the provider the answer in the tool schema.
    rememberReceiptValidator(tool, agrees);
    ctx.report?.({ stage: 'reference', title: 'Перепроверяю створки на исходном чертеже' });
    validate(await ctx.call({ ...request, tools: [tool], forceTool: operation, outputValidator: undefined,
      validateToolResult: reply => validate(reply, true),
      messages: [{ role: 'system', content: observation + 'Верни результат как вызов выбранного инструмента.' }, observed],
    }, 'reference', 'split'), true);
  }
  return { visualImage: proof.image, sources: roles, accessories: [], blocks: [{ id: 'cabinet', kind: 'cabinet', bbox: proof.bounds,
    faces: proof.leaves.map(bbox => ({ kind: 'door', bbox })) }] };
}
