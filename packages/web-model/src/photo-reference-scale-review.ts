import type { FastImageSize } from './fast-perception.js';
import type { ProviderMessage } from './go.js';
import { isProviderError } from './model-limit.js';
import type { StepContext } from './model-steps.js';
import { readPhotoDimensions, type PhotoDimensionPerception } from './photo-dimension-perception.js';
import type { WebTurnInput } from './planner.js';
import { parseProviderJson } from './provider-json.js';
import { imageContent } from './reference-context.js';
import { mentionsPhotoReference, namedReferenceDimensions, quotedLengthMm } from './reference-measurements.js';

type CabinetPhoto = Extract<PhotoDimensionPerception, { kind: 'cabinet' }>;

/** The product geometry is already registered. Observe only the new reference on that same photo. */
export async function readPhotoScaleReference(input: WebTurnInput, prior: CabinetPhoto, size: FastImageSize, ctx: StepContext) {
  const original = input.images[0];
  if (input.images.length !== 1 || prior.overview.image !== 1 || !original) return [];
  const parse = (message: ProviderMessage) => {
    const value: unknown = parseProviderJson(message.content);
    if (!value || typeof value !== 'object' || !('anchors' in value) || !Array.isArray(value.anchors))
      throw Error('Expected observed reference anchors.');
    return readPhotoDimensions({ role: 'assistant', content: JSON.stringify({ kind: 'other', subject: prior.subject,
      sources: prior.sources, anchors: value.anchors }) }, [size], 'json').anchors ?? [];
  };
  ctx.report?.({ stage: 'reference', title: 'Уточняю указанный ориентир масштаба на фото' });
  let answer: ProviderMessage;
  try {
    answer = await ctx.call({ session: ctx.session, deadline: ctx.deadline, retryConnection: false, tools: [], jsonObject: true,
      outputValidator: { operation: 'furniture_locate_photo_scale_reference', validate: message => !!parse(message) },
      messages: [{ role: 'system', content: 'Найди только предмет, названный как ориентир масштаба. Геометрия изделия уже известна. ' +
        'Верни один JSON {anchors:[{label,image,quad,plane,relation,basis,span}]}. image=1; quad — четыре угла предмета в пикселях фото. ' +
        'plane: coplanar|parallel-offset|different|unknown; relation: on-product|adjacent|unrelated. ' +
        'span:{axis,from,to,projection,source,valueMm,quote}, axis: width|height|length|diameter|depth|thickness, ' +
        'projection: front-parallel|foreshortened|uncertain. Размер в мм укажи только если он дан, с source="user" и буквальной цитатой. ' +
        'Для остальных размеров дай лишь видимые концы отрезка. Если предмет или концы неразличимы, верни {"anchors":[]}.' },
        { role: 'user', content: [{ type: 'text', text: input.text + '\nФото: ' + size.width + ' × ' + size.height +
          ' px. Передний контур изделия на этом кадре: ' + JSON.stringify(prior.overview.quad) + '.' }, imageContent(original)] }],
    }, 'reference', 'split');
  } catch (error) {
    if (isProviderError(error) && ['MODEL_INVALID', 'PROVIDER_CONTEXT_LIMIT', 'PROVIDER_OUTPUT_LIMIT', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(error.code)) return [];
    throw error;
  }
  return parse(answer).filter(anchor => {
    const { label, span } = anchor;
    if (!label || !span || !mentionsPhotoReference(input.text, label) || anchor.relation === 'unrelated') return false;
    const dimensions = namedReferenceDimensions(input.text, label);
    const named = span.axis === 'width' || span.axis === 'height' || span.axis === 'depth' ? dimensions[span.axis] : undefined;
    return named !== undefined || !!span.valueMm && span.source === 'user' && quotedLengthMm(input.text, span.quote, span.valueMm);
  });
}
