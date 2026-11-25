import { z } from 'zod';
import { fastAppearanceSchema, fastPerceptionSchema, type FastImageSize, type FastPerception } from './fast-perception.js';
import type { ProviderMessage } from './go.js';
import type { StepContext } from './model-steps.js';
import type { WebTurnInput } from './planner.js';
import { imageContent, notesText, type SourceNote } from './reference-context.js';
import { modelError } from './spec.js';
import { constructionVisionGuide } from './construction-evidence.js';

const coordinates = 'normalized-1000';
const repairSchema = fastAppearanceSchema.extend({ visualImage: z.literal(1), coordinates: z.literal(coordinates) });
type Accessory = FastPerception['accessories'][number];

function hasMeasuredDetails(item: Accessory) {
  return [item.widthMm, item.heightMm, item.depthMm, item.thicknessMm, item.slatPitchMm, item.slatWidthMm, item.finish]
    .some(value => value !== undefined);
}

function readRepair(message: ProviderMessage, previous: FastPerception) {
  try {
    const output = repairSchema.parse(JSON.parse(message.content ?? ''));
    const correctedBlocks = new Map(output.blocks.map(block => [block.id, block]));
    if (output.blocks.length !== previous.blocks.length || correctedBlocks.size !== previous.blocks.length ||
        previous.blocks.some(block => !correctedBlocks.has(block.id))) throw new Error('Нарушена идентификация блоков');
    const blocks = previous.blocks.map(block => ({ ...block, ...correctedBlocks.get(block.id)! }));
    const correctedParts = new Map(output.accessories.map(item => [item.id, item]));
    if (correctedParts.size !== output.accessories.length) throw new Error('Повтор идентификатора детали');
    const accessories = previous.accessories.flatMap(item => {
      const corrected = correctedParts.get(item.id);
      if (hasMeasuredDetails(item) && (!corrected || item.kind !== corrected.kind))
        throw new Error('Утрачена деталь с подтверждёнными параметрами');
      correctedParts.delete(item.id);
      return corrected ? [item.kind === corrected.kind ? { ...item, ...corrected } : corrected] : [];
    });
    accessories.push(...correctedParts.values());
    // Technical data remains attached to its original source and ID. This parse checks every normalized box.
    return fastPerceptionSchema.parse({ ...previous, blocks, accessories });
  } catch {
    throw modelError('MODEL_INVALID', 'Уточнённая разметка не прошла проверку координат или подтверждённых деталей.');
  }
}

const guide = [
  'Уточни видимые поля по одному приложенному кадру. Его локальный номер и visualImage — строго 1. Исходный номер приведён только для привязки на сервере.',
  'В ответе coordinates="normalized-1000". Все bbox — четыре целых числа от 0 до 1000 в порядке [лево,верх,право,низ]. Верх и лево — 0, нижняя и правая границы кадра — 1000, независимо от W/H. Предыдущие bbox уже в этой шкале.',
  'Исправь указанное расхождение, сохрани идентификаторы прежних блоков и подтверждённых деталей. Один bbox с count охватывает все повторения. Не угадывай скрытое открывание и не пересказывай размеры.',
  'Ответ — один JSON {visualImage:1, coordinates:"normalized-1000", blocks, accessories}. Для блока верни id,kind,bbox,faces. Поле фасада содержит kind,bbox и при наличии count,repeat,pull. Деталь содержит id,parentId,kind,bbox и при наличии count.',
  constructionVisionGuide,
].join('\n');

export async function repairAppearanceOnOriginal(input: Pick<WebTurnInput, 'images'>, size: FastImageSize | undefined, ctx: StepContext,
  notes: readonly SourceNote[], previous: FastPerception, problem: string): Promise<FastPerception> {
  const source = previous.visualImage, image = input.images[source - 1];
  if (!image || !size || !Number.isSafeInteger(size.width) || !Number.isSafeInteger(size.height) || size.width < 1 || size.height < 1)
    throw modelError('MODEL_INVALID', 'Для уточнения фасадов отсутствует исходный визуальный кадр.');
  const observations = { canvas: { visualImage: 1, sourceImage: source, coordinates, pixels: size },
    blocks: previous.blocks.map(({ id, kind, bbox, faces }) => ({ id, kind, bbox,
      faces: faces.map(({ kind, bbox, count, repeat, pull }) => ({ kind, bbox, count, repeat, pull })) })),
    accessories: previous.accessories.map(({ id, parentId, kind, bbox, count }) => ({ id, parentId, kind, bbox, count })),
  };
  const reply = await ctx.call({ session: ctx.session, deadline: ctx.deadline, retryConnection: false,
    recovery: { reasoningEffort: 'low' }, tools: [], outputValidator: { operation: 'furniture_perceive_casework',
      validate: message => { readRepair(message, previous); return true; } },
    messages: [{ role: 'system', content: guide }, { role: 'user', content: [
      { type: 'text', text: 'Приложенный кадр №1 — исходное изображение №' + source + '.\nЗамечание проверки: ' + problem +
        '\nПодтверждающие источники:\n' + notesText(notes) + '\nПредыдущие видимые поля:\n' + JSON.stringify(observations) },
      imageContent(image),
    ] }],
  }, 'reference', 'split');
  return readRepair(reply, previous);
}
