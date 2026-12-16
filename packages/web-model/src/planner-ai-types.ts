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

export interface PlannerAiProposal {
  kind: 'proposal';
  id: string;
  baseRevisionId: string;
  summary: string[];
  expiresAt: string;
  inference?: PlannerAiInference;
  inferences?: PlannerAiInference[];
}

export type PlannerAiReply = PlannerAiProposal | (import('./clarification.js').PlannerClarification & {
  baseRevisionId: string;
  inference?: PlannerAiInference;
  inferences?: PlannerAiInference[];
});
