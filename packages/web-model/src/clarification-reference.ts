import { z } from 'zod';
import type { CompoundPhotoNode, CompoundPhotoPerception, CompoundPhotoPoint } from './compound-photo-perception.js';
import type { FastImageSize } from './fast-perception.js';

const fraction = z.number().min(0).max(1);
const bounds = z.tuple([fraction, fraction, fraction, fraction])
  .refine(([left, top, right, bottom]) => left < right && top < bottom);

export const clarificationFrameSchema = z.object({
  label: z.string().min(1).max(140),
  bounds,
  imageSize: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }),
});

export type ClarificationFrame = z.infer<typeof clarificationFrameSchema>;
export type PhotoClarificationReference = ClarificationFrame & { image: number };

function visiblePoints(node: CompoundPhotoNode): CompoundPhotoPoint[] {
  return [
    ...node.planes.flatMap(plane => plane.quad.filter((_, corner) => !plane.hidden?.some(index => index === corner))),
    ...(node.profile?.polygon ?? []),
    ...(node.cylinder ? [node.cylinder.top, node.cylinder.bottom] : []),
    ...(node.cylinder?.topDiameter ?? []),
    ...(node.cylinder?.bottomDiameter ?? []),
  ];
}

/** Keep the frame in the selected attachment's coordinates, independent of its display size. */
export function compoundClarificationReference(
  observation: CompoundPhotoPerception, nodeId: string, sizes: readonly FastImageSize[],
): PhotoClarificationReference | undefined {
  const node = observation.assembly.nodes.find(candidate => candidate.id === nodeId);
  if (!node) return;
  const primary = observation.assembly.image;
  const regions = node.regions ?? [];
  for (const image of new Set([primary, ...regions.map(region => region.image)])) {
    const imageSize = sizes[image - 1];
    if (!imageSize) continue;
    const marked = regions.filter(region => region.image === image).flatMap(region => region.polygon);
    const outlines = image === primary ? [marked, visiblePoints(node)] : [marked];
    for (const points of outlines) {
      if (points.length < 2) continue;
      const x = points.map(point => point[0] / imageSize.width);
      const y = points.map(point => point[1] / imageSize.height);
      const frame = clarificationFrameSchema.safeParse({ label: node.name, imageSize,
        bounds: [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)] });
      if (frame.success) return { image, ...frame.data };
    }
  }
}
