import { readSources, type SourceNote } from './reference-context.js';
import type { StepContext } from './model-steps.js';
import type { WebTurnInput } from './planner.js';
import { modelError } from './spec.js';

export { referencesFitInline } from './reference-budget.js';

/** Complete the per-image evidence when the provider cannot accept the batch in one request. */
export async function completeSourceNotes(
  input: WebTurnInput,
  notes: readonly SourceNote[],
  ctx: StepContext,
  indices: readonly number[] = input.images.map((_, index) => index + 1),
): Promise<SourceNote[]> {
  const byImage = new Map(notes.map(note => [note.image, note]));
  const incomplete = (index: number) => !byImage.has(index) || byImage.get(index)?.needsOriginal;
  const missing = new Set(indices.filter(incomplete));
  if (missing.size) {
    ctx.report?.({
      stage: 'reference',
      title: 'Читаю недостающие источники по одному',
      detail: 'Вместо большого запроса передаю проверенные признаки каждого изображения.',
    });
    for (const note of await readSources(input, ctx, false, missing)) byImage.set(note.image, note);
  }
  const unread = indices.filter(incomplete);
  if (unread.length) {
    const listed = unread.slice(0, 12).join(', №');
    const tail = unread.length > 12 ? ' и ещё ' + (unread.length - 12) : '';
    throw modelError('MODEL_INVALID', 'Не удалось надёжно прочитать изображения №' + listed + tail + ' по отдельности.');
  }
  return [...byImage.values()].sort((left, right) => left.image - right.image);
}
