export interface PlannerAiSelection {
  blockId?: string;
  openingId?: string;
  partId?: string;
}

export interface PlannerAiInference {
  modelId: string;
  operation: string;
  durationMs?: number;
}
export type ConstructionMatch = {id:string;label:string;reason:string};

export interface PlannerAiProposal {
  kind: 'proposal';
  pendingQuestion?:import('./clarification.js').PlannerClarification;
  id: string;
  baseRevisionId: string;
  summary: string[];
  matches?: ConstructionMatch[];
  expiresAt: string;
  inference?: PlannerAiInference;
  inferences?: PlannerAiInference[];
}

export type PlannerAiReply = PlannerAiProposal | (import('./clarification.js').PlannerClarification & {
  baseRevisionId: string;
  matches?: ConstructionMatch[];
  inference?: PlannerAiInference;
  inferences?: PlannerAiInference[];
});
