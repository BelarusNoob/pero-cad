import type { Tariff, Usage } from './pricing.js';

export type Attempt = {
  id:string;
  workspaceId:string;
  userId:string;
  itemId:string|null;
  revisionId:string|null;
  jobId:string;
  operation:'create'|'edit'|'review'|'repair'|'index'|'probe';
  role:'designer'|'reviewer'|'library'|'system';
  provider:string;
  profileVersion:string;
  model:string;
  tariff:Tariff|null;
};
export type Outcome = {
  status:'answered'|'invalid'|'failed'|'cancelled'|'unknown';
  usage:Usage|null;
  actualModel:string|null;
};
export type Expense = Attempt & Omit<Outcome,'status'> & {
  status:Outcome['status']|'started';
  startedAt:string;
  endedAt:string|null;
  amount:string|null;
  currency:string|null;
};
