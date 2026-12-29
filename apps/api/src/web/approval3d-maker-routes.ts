import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isMakerQuery, isMakerReport, type MakerQuery } from '../../../../scripts/approval3d/knowledge-maker.js';
import type { KnowledgeProvider } from './approval3d-knowledge-config.js';
import { searchMakers } from './approval3d-maker-search.js';
import { WebError } from './types.js';

const denied = () => new WebError(403, 'Поиск фурнитуры недоступен для этой учётной записи.');
const invalid = () => new WebError(400, 'Проверьте параметры поиска фурнитуры.');

function parseQuery(bytes: Buffer): MakerQuery {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(text, (_key, field: unknown, context?: { source?: string }) => {
      if (typeof field === 'number' && String(field) !== context?.source) throw invalid();
      return field;
    });
    // Все разрешённые параметры скалярные и не содержат двоеточий.
    if (isMakerQuery(value) && text.split(':').length === Object.keys(value).length + 1) return value;
  } catch {
    // Не возвращаем присланные строки и подробности разбора.
  }
  throw invalid();
}

export function registerApproval3dMakerRoutes(
  app: FastifyInstance,
  requireOwner: (request: FastifyRequest) => Promise<string>,
  knowledge: KnowledgeProvider | undefined,
) {
  app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    scope.post<{ Body: Buffer }>('/approval3d/knowledge/fittings', { bodyLimit: 4096 }, async request => {
      const owner = await requireOwner(request);
      const maker = knowledge?.maker;
      const allowed = () => knowledge?.mode === 'library' && knowledge.allowed(owner)
        && maker === knowledge.maker && maker?.allowed(owner);
      if (!maker || !allowed()) throw denied();
      if (request.url.includes('?')) throw invalid();
      const query = parseQuery(request.body);
      let report;
      try {
        report = searchMakers(await maker.read(owner), query);
        if (!isMakerReport(report)) throw new Error();
      } catch {
        throw new WebError(503, 'Сведения о фурнитуре временно недоступны.');
      }
      if (await requireOwner(request) !== owner || !allowed()) throw denied();
      return report;
    });
  });
}
