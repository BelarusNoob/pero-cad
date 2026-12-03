import type { FastifyReply } from 'fastify';
import type { Readable } from 'node:stream';
import {
  DrawingFormatLimit, DrawingFormatUnavailable, renderDrawingPng, renderDrawingsPdf, type DrawingFileFormat,
} from '@bazis/web-model';
import { WebError } from './types.js';

type FileFormat = DrawingFileFormat | 'zip';
const mime: Record<FileFormat, string> = {
  svg: 'image/svg+xml; charset=utf-8',
  png: 'image/png',
  pdf: 'application/pdf',
  zip: 'application/zip',
};
export const drawingFormats = ['svg', 'png', 'pdf'] as const;

export function drawingFormat<T extends FileFormat>(value: unknown, formats: readonly T[], fallback: T): T {
  const found = formats.find(format => format === (value ?? fallback));
  if (!found) throw new WebError(400, 'Выберите доступный формат.');
  return found;
}

export function drawingHeaders(reply: FastifyReply, revisionId: string) {
  reply.header('Cache-Control', 'private, no-store').header('X-Robots-Tag', 'noindex, nofollow')
    .header('X-Pero-Revision-Id', revisionId);
}

export function sendDrawingFile(reply: FastifyReply, revisionId: string, name: string, format: FileFormat, data: Buffer | string | Readable) {
  const safeName = name.replace(/[^a-z0-9._-]/giu, '_').slice(0, 100);
  drawingHeaders(reply, revisionId);
  return reply.header('Content-Disposition', `attachment; filename="${safeName}.${format}"`)
    .type(mime[format]).send(data);
}

export async function drawingWork<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (failure) {
    if (failure instanceof DrawingFormatLimit) throw new WebError(413, failure.message);
    if (failure instanceof DrawingFormatUnavailable) throw new WebError(422, failure.message);
    throw failure;
  }
}

export async function drawingFile(svg: string, format: DrawingFileFormat, title: string) {
  if (format === 'svg') return svg;
  return drawingWork(() => format === 'png' ? renderDrawingPng(svg) : renderDrawingsPdf([svg], title));
}
