import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decorTextureParams, defaultDecorCatalog, type DecorCatalog, type DecorEntry } from '@bazis/web-model';
import { WebError } from './types.js';

export interface DecorsRouteOptions {
  /** Real route registration passes the shared session guard; tests pass their own. */
  requireSession: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  path?: string;
  privateAssets?: boolean;
  catalog?: DecorCatalog;
}

const itemFields = (entry: DecorEntry, path: string) => ({
  id: entry.id,
  brand: entry.brand,
  code: entry.code,
  name: entry.name,
  category: entry.category,
  light: entry.light,
  thumbUrl: `/api/web${path}/${entry.id}/thumb`,
  textureUrl: `/api/web${path}/${entry.id}/texture`,
});

function decorImageReply(reply: FastifyReply, request: FastifyRequest, image: { bytes: Buffer; etag: string } | undefined, privateAssets = false) {
  if (!image) throw new WebError(404, 'Декор не найден.');
  if (privateAssets) return reply.header('Cache-Control', 'private, no-store').type('image/jpeg').send(image.bytes);
  const etag = `"${image.etag}"`;
  if (request.headers['if-none-match'] === etag) return reply.code(304).send();
  return reply.code(200).header('etag', etag).header('content-type', 'image/jpeg')
    .header('cache-control', 'public, max-age=31536000, immutable').send(image.bytes);
}

/** Catalog of facade decors: paginated listing plus immutable thumbnail and texture bytes. */
export function registerDecorsRoutes(scope: FastifyInstance, options: DecorsRouteOptions) {
  const catalog = options.catalog ?? defaultDecorCatalog();
  const path = options.path ?? '/decors';

  scope.get(path, async (request, reply) => {
    await options.requireSession(request, reply);
    const query = request.query as Record<string, string | undefined>;
    const page = catalog.page({
      category: query.category,
      brand: query.brand,
      q: query.q,
      offset: query.offset !== undefined ? Number(query.offset) : undefined,
      limit: query.limit !== undefined ? Number(query.limit) : undefined,
    });
    return { brands: page.brands, total: page.total, items: page.items.map(entry => itemFields(entry, path)) };
  });

  scope.get<{ Params: { id: string } }>(path + '/:id/thumb', async (request, reply) => {
    await options.requireSession(request, reply);
    return decorImageReply(reply, request, catalog.thumb(request.params.id), options.privateAssets);
  });

  scope.get<{ Params: { id: string } }>(path + '/:id/texture', async (request, reply) => {
    await options.requireSession(request, reply);
    const id = request.params.id;
    const entry = catalog.find(id);
    if (entry) {
      const match = decorTextureParams(entry);
      reply.header('X-Pero-Repeat-X-Mm', String(match.scaleMm));
      reply.header('X-Pero-Repeat-Y-Mm', String(match.scaleMmY));
      reply.header('X-Pero-Rotation-Deg', String(match.rotationDeg));
      reply.header('X-Pero-Decor-Color', match.color);
    }
    return decorImageReply(reply, request, catalog.texture(id), options.privateAssets);
  });
}
