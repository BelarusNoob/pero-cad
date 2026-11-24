/* Доменные инструменты furniture_* (ТЗ 7.4): единственный контролируемый
 * канал, через который модель получает контекст и предлагает план.
 * Права по умолчанию deny; built-in bash/edit/webfetch не экспортируются.
 */

import type { Pool } from 'pg';
import type { ToolBridge } from './adapter.js';
import { builtinCatalog } from '@bazis/catalogs';
import type { FurnitureSpec, TurnPlan } from '@bazis/domain';
import { validateSpec } from '@bazis/validation';
import { reducePlan } from '@bazis/domain';

export interface ToolContext {
  turnId: string;
  generation: number;
  spec: FurnitureSpec;
  catalog: ReturnType<typeof builtinCatalog>;
  idPool: { moduleIds: string[] };
  /** Сюда tool пишет план; оркестратор берёт последний. */
  submitted: TurnPlan | null;
  closed: boolean;
}

export class FurnitureToolBridge implements ToolBridge {
  constructor(private pool: Pool, private ctxFor: (turnId: string) => ToolContext) {}

  listTools() {
    return [
      {
        name: 'furniture_context',
        description:
          'Контекст хода: текущий FurnitureSpec (модули), ревизия spec, пул ДОПУСТИМЫХ id новых модулей и каталог материалов. ' +
          'baseRevision плана обязан равняться revision из этого ответа; id нового модуля бери ТОЛЬКО из idPool.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'furniture_catalog',
        description: 'Разрешённые материалы/кромки/профили; kind: materials | edges | runners | facades',
        parameters: {
          type: 'object',
          properties: { kind: { type: 'string' }, query: { type: 'string' } },
        },
      },
      {
        name: 'furniture_preview',
        description: 'Расчёт кандидата плана без мутации: размеры, warnings, ошибки',
        parameters: {
          type: 'object',
          properties: { plan: { type: 'object' } },
          required: ['plan'],
        },
      },
      {
        name: 'furniture_validate',
        description: 'Структурированные ошибки плана с JSON paths',
        parameters: {
          type: 'object',
          properties: { plan: { type: 'object' } },
          required: ['plan'],
        },
      },
      {
        name: 'furniture_submit_plan',
        description:
          'Отправить план хода. ТОЛЬКО эта схема: ' +
          '{kind:"propose", baseRevision:<rev из furniture_context>, summary:строка, assumptions:[строки], ' +
          'operations:[{op:"addModule", module:{id:"<из пула>", name:строка, category:"cabinet", template:"cabinet", ' +
          'placement:{translation:[0,0,0], yaw:0}, dimensions:{widthMm,heightMm,depthMm}, ' +
          'carcass:{materialId:"board-16", thicknessMm:16}, shelves:{layout:"even", count:N, bottomsMm:[], frontRecessMm:0}, ' +
          'back:{mode:"overlay", materialId:"back-3", thicknessMm:3, recessMm:0}}}]} ' +
          '— или {op:"replaceModule", moduleId, module}, или {op:"removeModule", moduleId}. ' +
          'Не изобретай других полей; id модуля и материалы — строго из furniture_context/furniture_catalog.',
        parameters: {
          type: 'object',
          properties: { plan: { type: 'object' } },
          required: ['plan'],
        },
      },
      {
        name: 'furniture_clarify',
        description: 'Завершить ход вопросом без изменения сцены',
        parameters: {
          type: 'object',
          properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } },
          required: ['question'],
        },
      },
    ];
  }

  async call(turnId: string, generation: number, name: string, args: Record<string, unknown>): Promise<unknown> {
    const ctx = this.ctxFor(turnId);
    if (ctx.closed || ctx.generation !== generation) {
      throw new Error('ход закрыт или поколение не совпадает: tool call отклонён');
    }
    switch (name) {
      case 'furniture_context': {
        return { spec: ctx.spec, idPool: ctx.idPool, catalogRevision: ctx.catalog.revision };
      }
      case 'furniture_catalog': {
        // kind нормализуем: модель пишет material/backpanel/edge — ведём
        // к каноническим разделам каталога, чтобы поиск не молчал.
        const rawKind = String(args['kind'] ?? 'materials').toLowerCase();
        const kind = rawKind === 'material' || rawKind === 'materials' || rawKind === 'board'
          ? 'materials'
          : rawKind === 'backpanel' || rawKind === 'back' ? 'materials'
          : rawKind === 'edge' || rawKind === 'edges' ? 'edges'
          : rawKind === 'runner' || rawKind === 'runners' ? 'runners'
          : rawKind === 'facade' || rawKind === 'facades' ? 'facades' : 'materials';
        const query = String(args['query'] ?? '').toLowerCase();
        const src = kind === 'materials' ? ctx.catalog.materials
          : kind === 'edges' ? ctx.catalog.edges
          : kind === 'runners' ? ctx.catalog.runners
          : ctx.catalog.facades;
        return Object.values(src).filter((x: { displayName?: string; id?: string }) =>
          !query || (x.displayName ?? '').toLowerCase().includes(query) || (x.id ?? '').includes(query));
      }
      case 'furniture_preview':
      case 'furniture_validate': {
        const plan = args['plan'] as TurnPlan;
        const issues = this.previewIssues(ctx, plan);
        return { ok: issues.length === 0, issues };
      }
      case 'furniture_submit_plan': {
        const plan = args['plan'] as TurnPlan;
        const issues = this.previewIssues(ctx, plan);
        if (issues.length) return { ok: false, issues };
        // Повторный submit с тем же hash идемпотентен; другой — конфликт.
        if (ctx.submitted) {
          const oldHash = JSON.stringify(ctx.submitted);
          const newHash = JSON.stringify(plan);
          if (oldHash !== newHash) return { ok: false, issues: [{ path: 'plan', message: 'конфликт: план уже принят' }] };
          return { ok: true, duplicate: true };
        }
        ctx.submitted = plan;
        return { ok: true };
      }
      case 'furniture_clarify': {
        ctx.submitted = {
          kind: 'clarify',
          question: String(args['question'] ?? ''),
          options: (args['options'] as string[]) ?? [],
        };
        return { ok: true };
      }
      default:
        throw new Error('инструмент не разрешён: ' + name);
    }
  }

  /** Проверка плана против НАСТОЯЩЕГО конвейера: схема → reduce → validate.
   * Любое несоответствие схемы — issues с путями, а не молчаливое «ok». */
  private previewIssues(ctx: ToolContext, plan: TurnPlan): { path: string; message: string }[] {
    if (!plan || typeof plan !== 'object') {
      return [{ path: 'plan', message: 'план должен быть объектом' }];
    }
    // clarify/answer — тоже часть контракта; остальное обязано быть propose.
    if (plan.kind === 'clarify' || plan.kind === 'answer') return [];
    const issues: { path: string; message: string }[] = [];
    const record: Record<string, unknown> = { ...plan };
    if (record['kind'] === undefined) {
      issues.push({ path: 'plan.kind', message: 'нет kind: ожидается "propose" (или clarify/answer)' });
    } else if (record['kind'] !== 'propose') {
      issues.push({ path: 'plan.kind', message: `kind ${JSON.stringify(record['kind'])} не поддерживается: ожидается propose` });
    }
    if (typeof record['baseRevision'] !== 'number') {
      issues.push({ path: 'plan.baseRevision', message: 'обязано быть числом — revision из furniture_context' });
    }
    if (!Array.isArray(record['operations']) || record['operations'].length === 0) {
      issues.push({ path: 'plan.operations', message: 'обязан быть непустым массивом операций addModule/replaceModule/removeModule' });
    } else {
      record['operations'].forEach((op, i) => {
        const o = op as Record<string, unknown>;
        if (o['op'] !== 'addModule' && o['op'] !== 'replaceModule' && o['op'] !== 'removeModule') {
          issues.push({ path: `plan.operations[${i}].op`, message: `неизвестная операция ${JSON.stringify(o['op'])}: addModule | replaceModule | removeModule` });
        }
        const m = o['module'] as Record<string, unknown> | undefined;
        if (o['op'] === 'addModule' || o['op'] === 'replaceModule') {
          if (!m || typeof m !== 'object') {
            issues.push({ path: `plan.operations[${i}].module`, message: 'нет объекта module' });
          } else {
            if (!ctx.idPool.moduleIds.includes(String(m['id'] ?? ''))) {
              issues.push({ path: `plan.operations[${i}].module.id`, message: `id ${JSON.stringify(m['id'])} не из пула ${JSON.stringify(ctx.idPool.moduleIds)} — возьми свободный id из furniture_context` });
            }
            const dims = m['dimensions'] as Record<string, number> | undefined;
            if (!dims || typeof dims.widthMm !== 'number' || typeof dims.heightMm !== 'number' || typeof dims.depthMm !== 'number') {
              issues.push({ path: `plan.operations[${i}].module.dimensions`, message: 'dimensions.widthMm/heightMm/depthMm обязательны (числа, мм)' });
            }
            const carc = m['carcass'] as Record<string, unknown> | undefined;
            if (!carc || typeof carc['materialId'] !== 'string' || !(carc['materialId'] in ctx.catalog.materials)) {
              issues.push({ path: `plan.operations[${i}].module.carcass.materialId`, message: `materialId ${JSON.stringify(carc?.['materialId'])} отсутствует в каталоге (furniture_catalog kind=materials)` });
            }
            if (!m['placement'] || !m['template']) {
              issues.push({ path: `plan.operations[${i}].module`, message: 'обязательны placement:{translation:[x,y,z],yaw} и template:"cabinet"' });
            }
          }
        }
      });
    }
    if (issues.length) return issues;

    // Схема прошла — настоящий конвейер.
    try {
      const reduced = reducePlan(ctx.spec, plan, ctx.idPool);
      return validateSpec(reduced.spec, ctx.catalog);
    } catch (e) {
      return [{ path: 'plan', message: (e as Error).message }];
    }
  }
}
