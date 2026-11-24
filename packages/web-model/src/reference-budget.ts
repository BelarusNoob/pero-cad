import type { WebTurnInput } from './planner.js';

// JSON serialization retains another copy of the data URIs. Keep the inline
// representation bounded and compact larger batches after reading each source.
const MAX_INLINE_REFERENCE_CHARS = 64 * 1024 * 1024;

export function referencesFitInline(input: Pick<WebTurnInput, 'images'>, indices: readonly number[]): boolean {
  let total = 0;
  for (const index of indices) {
    const image = input.images[index - 1];
    if (!image) continue;
    const bytes = image.byteLength;
    if (typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0) {
      total += 4 * Math.ceil(bytes / 3);
    } else {
      // With a lazy attachment, the backing store provides byteLength.
      const data = Object.getOwnPropertyDescriptor(image, 'data')?.value;
      if (typeof data !== 'string') return false;
      total += data.length;
    }
    if (total > MAX_INLINE_REFERENCE_CHARS) return false;
  }
  return true;
}
