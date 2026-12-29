export const deepSeekId = 'go:deepseek-v4.1-flash';
export type ReasoningEffort = 'low' | 'high' | 'max';

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return value === 'low' || value === 'high' || value === 'max';
}

export const approvalProfiles = Object.freeze([
  Object.freeze({ id: 'openai:gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'openai', effort: 'high' } as const),
  Object.freeze({ id: 'openai:gpt-6.2-sol', label: 'GPT-6.2 Sol', provider: 'openai', effort: 'high' } as const),
  Object.freeze({ id: 'openai:gpt-6.1-terra', label: 'GPT-6.1 Terra', provider: 'openai', effort: 'high' } as const),
  Object.freeze({ id: 'openai:gpt-6-luna', label: 'GPT-6 Luna', provider: 'openai', effort: 'high' } as const),
  Object.freeze({ id: deepSeekId, label: 'DeepSeek V4.1 Flash', provider: 'go', effort: 'low' } as const),
  Object.freeze({ id: 'go:glm-5.3-flash', label: 'GLM-5.3-Flash', provider: 'go', effort: 'low' } as const),
] as const);

export type ApprovalProfileId = typeof approvalProfiles[number]['id'];
export type ApprovalProfile = {
  id: ApprovalProfileId; label: string; provider: 'openai' | 'go'; effort: 'high' | 'low';
};
export type ApprovalInference =
  | { execution: 'provider'; profileId: ApprovalProfileId; actual: ApprovalProfileId }
  | { execution: 'local' | 'import'; profileId?: ApprovalProfileId; actual?: never }
  | { execution: 'unknown'; profileId?: never; actual?: never };

export function checkedApprovalInference(value: unknown): ApprovalInference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'execution')) return;
  const { execution, profileId, actual } = value as Record<string, unknown>;
  const id = approvalProfiles.find(item => item.id === profileId)?.id;
  const count = Object.keys(value).length;
  if (execution === 'unknown' && count === 1) return { execution };
  if (execution === 'local' || execution === 'import') {
    if (count === 1) return { execution };
    if (count === 2 && id && Object.hasOwn(value, 'profileId')) return { execution, profileId: id };
  }
  if (execution === 'provider' && count === 3 && id && actual === id &&
      Object.hasOwn(value, 'profileId') && Object.hasOwn(value, 'actual')) {
    return { execution, profileId: id, actual: id };
  }
}
