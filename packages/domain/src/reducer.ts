/* DomainReducer: применяет типизированные операции TurnPlan к FurnitureSpec.
 * Редьюсер детерминирован, не ходит в сеть и не знает про LLM.
 * Неоднозначные операции (два воздействия на один модуль) отвергаются.
 */

import type { FurnitureSpec, FurnitureModule } from './spec.js';
import type { TurnPlan, TurnPlanPropose } from './turn-plan.js';
import { DomainError, type ModuleId } from '@bazis/contracts';

export interface ReduceResult {
  spec: FurnitureSpec;
  /** Модули, которые компилятор перестроит (для диффа сцен). */
  rebuiltRoots: ModuleId[];
  removedRoots: ModuleId[];
}

export function reducePlan(spec: FurnitureSpec, plan: TurnPlanPropose, idPool: { readonly moduleIds: readonly string[] }): ReduceResult {
  if (plan.baseRevision !== spec.revision) {
    throw new DomainError('AMBIGUOUS_PLAN', `план построен на ревизии ${plan.baseRevision}, текущая ${spec.revision}`);
  }

  const touched = new Set<string>();
  const modules = new Map<string, FurnitureModule>(spec.modules.map((m) => [m.id as string, m]));
  const removedRoots: ModuleId[] = [];
  const rebuiltRoots: ModuleId[] = [];

  const touch = (id: string, what: string) => {
    if (touched.has(id)) throw new DomainError('AMBIGUOUS_PLAN', `модуль ${id} изменяется дважды в одном плане (${what})`);
    touched.add(id);
  };

  for (const op of plan.operations) {
    switch (op.op) {
      case 'addModule': {
        const id = op.module.id as string;
        if (modules.has(id)) throw new DomainError('MODULE_ID_TAKEN', `модуль ${id} уже существует`);
        if (!idPool.moduleIds.includes(op.module.id)) {
          throw new DomainError('MODULE_ID_UNKNOWN', `id ${id} не выдан сервером (нет в пуле furniture_context)`);
        }
        touch(id, 'add');
        modules.set(id, op.module);
        rebuiltRoots.push(op.module.id);
        break;
      }
      case 'replaceModule': {
        const id = op.moduleId as string;
        if ((op.module.id as string) !== id) {
          throw new DomainError('AMBIGUOUS_PLAN', `replaceModule: moduleId=${id}, но module.id=${op.module.id as string}`);
        }
        const existing = modules.get(id);
        if (!existing) throw new DomainError('MODULE_NOT_FOUND', `модуль ${id} не найден`);
        // placement нового модуля обязан совпасть: replace не перемещает.
        if (existing.placement.translation.some((v, i) => v !== op.module.placement.translation[i]) || existing.placement.yaw !== op.module.placement.yaw) {
          throw new DomainError('AMBIGUOUS_PLAN', 'replaceModule не может менять placement: это отдельная операция');
        }
        touch(id, 'replace');
        modules.set(id, op.module);
        rebuiltRoots.push(op.module.id);
        break;
      }
      case 'removeModule': {
        const id = op.moduleId as string;
        if (!modules.has(id)) throw new DomainError('MODULE_NOT_FOUND', `модуль ${id} не найден`);
        touch(id, 'remove');
        modules.delete(id);
        removedRoots.push(op.moduleId);
        break;
      }
    }
  }

  const next: FurnitureSpec = {
    ...spec,
    revision: spec.revision + 1,
    modules: [...modules.values()],
  };
  return { spec: next, rebuiltRoots, removedRoots };
}

/** Стабильный корневой ключ модуля: только серверные managed roots. */
export function moduleRootKey(projectId: string, moduleId: string): string {
  return `bazis-ai:${projectId}:${moduleId}`;
}
