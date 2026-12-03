import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { CadAssemblyPushStore } from './cad-assembly-push-store.js';
import { pushEndpoint, validPushKeys, type AssemblyPushOptions } from './cad-assembly-push-transport.js';
import { WebError } from './types.js';
import { id } from './web-input.js';

type PushRoutes = { store: CadAssemblyPushStore; config?: AssemblyPushOptions; requireAssembler: (request: FastifyRequest) => Promise<string> };

const subscription = z.object({
  endpoint: z.string().max(2048),
  expirationTime: z.number().finite().positive().max(8_640_000_000_000_000).nullable().optional(),
  keys: z.object({ p256dh: z.string().length(87), auth: z.string().length(22) }).strict(),
}).strict();

export function registerCadAssemblyPushRoutes(app: FastifyInstance, { store, config, requireAssembler }: PushRoutes) {
  const path = '/assembly/push';
  app.get(path + '/config', async request => {
    await requireAssembler(request);
    return config ? { enabled: true, applicationServerKey: config.applicationServerKey } : { enabled: false };
  });
  app.post(path + '/subscriptions', { bodyLimit: 4096 }, async request => {
    const owner = await requireAssembler(request);
    if (!config) throw new WebError(503, 'Уведомления пока недоступны.');
    const input = subscription.safeParse(request.body);
    if (!input.success) throw new WebError(400, 'Не удалось прочитать подписку браузера.');
    const { endpoint, expirationTime, keys } = input.data;
    const url = pushEndpoint(endpoint);
    const expiresAt = expirationTime == null ? null : new Date(expirationTime);
    if (!url || !validPushKeys(keys) || (expiresAt && expiresAt.getTime() <= Date.now()))
      throw new WebError(400, 'Не удалось подтвердить адрес, срок или ключи подписки.');
    return store.subscribe(owner, config.applicationServerKey, { endpoint: url.href, keys }, expiresAt);
  });
  app.get<{ Params: { id: string } }>(path + '/subscriptions/:id', async request => {
    const owner = await requireAssembler(request);
    const device = id(request.params.id, 'Подписка не найдена.');
    const stored = config && await store.device(owner, device, config.applicationServerKey);
    if (!stored) throw new WebError(404, 'Подписка не найдена.');
    return stored;
  });
  app.delete<{ Params: { id: string } }>(path + '/subscriptions/:id', async (request, reply) => {
    const owner = await requireAssembler(request);
    await store.unsubscribe(owner, id(request.params.id, 'Подписка не найдена.'));
    return reply.code(204).send();
  });
}
