/* TurnPlan — то, что возвращает LLM через furniture_submit_plan.
 * ТРИ вида: clarify | answer | propose. Поле operations — типизированные
 * операции над spec, не JSON Patch.
 */

import type { FurnitureModule } from './spec.js';
import type { ModuleId } from '@bazis/contracts';

export interface TurnPlanClarify {
  kind: 'clarify';
  question: string;
  options: string[];
}

export interface TurnPlanAnswer {
  kind: 'answer';
  text: string;
}

export interface OpAddModule {
  op: 'addModule';
  /** Только из пула, выданного furniture_context. */
  module: FurnitureModule;
}

export interface OpReplaceModule {
  op: 'replaceModule';
  moduleId: ModuleId;
  /** id внутри обязан совпадать с moduleId. */
  module: FurnitureModule;
}

export interface OpRemoveModule {
  op: 'removeModule';
  moduleId: ModuleId;
}

export type ModuleOp = OpAddModule | OpReplaceModule | OpRemoveModule;

export interface TurnPlanPropose {
  kind: 'propose';
  /** Ревизия, на которую опирался план; должна совпасть с текущей verified. */
  baseRevision: number;
  summary: string;
  /** Размеры/допущения, которые пользователь видит перед apply. */
  assumptions: string[];
  operations: ModuleOp[];
}

export type TurnPlan = TurnPlanClarify | TurnPlanAnswer | TurnPlanPropose;
