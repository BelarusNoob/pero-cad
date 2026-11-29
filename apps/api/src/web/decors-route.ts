import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { defaultDecorCatalog, type DecorCatalog, type DecorEntry } from '@bazis/web-model';
import { WebError } from './types.js';

export interface DecorsRouteOptions {
  /** Real route registration passes the shared session guard; tests pass their own. */
  requireSession: (request: FastifyRequest) => Promise<unknown>;
  catalog?: DecorCatalog;
}

const ITEM_FIELDS = (entry: DecorEntry) => ({
  id: entry.id,
  brand: entry.brand,
  code: entry.code,
  name: entry.name,
  category: entry.category,
  light: entry.light,
  thumbUrl: `/api/web/decors/${entry.id}/thumb`,
  textureUrl: `/api/web/decors/${entry.id}/texture`,
});

function decorImageReply(reply: FastifyReply, request: FastifyRequest, image: { bytes: Buffer; etag: string } | undefined) {
  if (!image) throw new WebError(404, 'Декор не найден.');
  const etag = `"${image.etag}"`;
  if (request.headers['if-none-match'] === etag) return reply.code(304).send();
  return reply.code(200).header('etag', etag).header('content-type', 'image/jpeg')
    .header('cache-control', 'public, max-age=31536000, immutable').send(image.bytes);
}

/** Catalog of facade decors: paginated listing plus immutable thumbnail and texture bytes. */
export function registerDecorsRoutes(scope: FastifyInstance, options: DecorsRouteOptions) {
  const catalog = options.catalog ?? defaultDecorCatalog();

  scope.get('/decors', async request => {
    await options.requireSession(request);
    const query = request.query as Record<string, string | undefined>;
    const page = catalog.page({
      category: query.category,
      brand: query.brand,
      q: query.q,
      offset: query.offset !== undefined ? Number(query.offset) : undefined,
      limit: query.limit !== undefined ? Number(query.limit) : undefined,
    });
    return { brands: page.brands, total: page.total, items: page.items.map(ITEM_FIELDS) };
  });

  scope.get<{ Params: { id: string } }>('/decors/:id/thumb', async (request, reply) => {
    await options.requireSession(request);
    return decorImageReply(reply, request, catalog.thumb(request.params.id));
  });

  scope.get<{ Params: { id: string } }>('/decors/:id/texture', async (request, reply) => {
    await options.requireSession(request);
    return decorImageReply(reply, request, catalog.texture(request.params.id));
  });
}
