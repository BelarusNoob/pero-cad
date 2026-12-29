import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isKnowledgeQuery, type KnowledgeQuery, type KnowledgeReport } from '../../../../scripts/approval3d/knowledge.js';
import type { KnowledgeProvider } from './approval3d-knowledge-config.js';
import { searchKnowledge } from './approval3d-knowledge-search.js';
import { WebError } from './types.js';

const denied = () => new WebError(403, 'Поиск по образцам недоступен для этой учётной записи.');
const unavailable = () => new WebError(503, 'Справочник образцов временно недоступен.');
const invalid = () => new WebError(400, 'Проверьте параметры поиска по образцам.');

function parseQuery(body: string): KnowledgeQuery {
  try {
    const value: unknown = JSON.parse(body, (key, field: unknown, context?: { source?: string }) => {
      if (typeof field === 'number') {
        // Разрешаем незначащие нули, но не округление ненулевого интервала до нуля.
        const literal = context?.source ?? '';
        if (!/^\d+(?:\.\d+)?$/u.test(literal)) throw invalid();
        const [whole, fraction] = literal.split('.');
        if (fraction && ['version', 'drawers', 'doors', 'limit'].includes(key)) throw invalid();
        const tail = fraction?.replace(/0+$/u, '');
        if (String(field) !== (tail ? whole + '.' + tail : whole)) throw invalid();
      }
      return field;
    });
    // У плоского запроса ни в одном разрешённом ключе или значении нет двоеточия.
    // Каждый повтор поля добавил бы ещё один разделитель до разбора JSON.
    if (isKnowledgeQuery(value) && body.split(':').length === Object.keys(value).length + 1) return value;
  } catch {
    // Детали разбора могут содержать присланные строки.
  }
  throw invalid();
}

// Внутренний вызов получает владельца из проверенной сессии, как и обработчик HTTP.
export async function findKnowledge(
  owner: string, query: KnowledgeQuery, provider: KnowledgeProvider | undefined,
): Promise<KnowledgeReport> {
  if (!provider?.allowed(owner)) throw denied();
  if (!isKnowledgeQuery(query)) throw invalid();
  try {
    const index = await provider.read(owner);
    return searchKnowledge(index, query);
  } catch {
    throw unavailable();
  }
}

export function registerApproval3dKnowledgeRoutes(
  app: FastifyInstance,
  requireOwner: (request: FastifyRequest) => Promise<string>,
  provider: KnowledgeProvider | undefined,
) {
  app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    scope.post<{ Body: string }>('/approval3d/knowledge/search', { bodyLimit: 4096 }, async request => {
      const owner = await requireOwner(request);
      if (request.url.includes('?')) throw invalid();
      const report = await findKnowledge(owner, parseQuery(request.body), provider);
      if (await requireOwner(request) !== owner || !provider?.allowed(owner)) throw denied();
      return report;
    });
  });
}
