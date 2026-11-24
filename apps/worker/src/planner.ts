/* ScriptedPlanner: планировщик для тестов и оффлайн-прогонов.
 * НЕ имитирует «умный ИИ»: план задаётся явно (тестом/скриптом) и проходит
 * через НАСТОЯЩИЙ конвейер валидации/компиляции. В production worker
 * вместо него подключается OpenCodeRuntimeAdapter.
 */

import type { Planner, PlannerInput } from './orchestrator.js';
import type { TurnPlan } from '@bazis/domain';

export class ScriptedPlanner implements Planner {
  private queue: { match?: (input: PlannerInput) => boolean; plan: TurnPlan }[] = [];

  /** Задать следующий план (одноразово) или правило на все вызовы. */
  enqueue(plan: TurnPlan, match?: (input: PlannerInput) => boolean): this {
    this.queue.push({ plan, match });
    return this;
  }

  async plan(input: PlannerInput): Promise<TurnPlan> {
    const idx = this.queue.findIndex((q) => !q.match || q.match(input));
    if (idx === -1) {
      throw new Error('ScriptedPlanner: очередь планов пуста — это не фиктивный ответ, а ошибка теста');
    }
    const [item] = this.queue.splice(idx, 1);
    return item.plan;
  }
}
