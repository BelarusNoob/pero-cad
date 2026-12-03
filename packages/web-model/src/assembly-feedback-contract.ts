export const feedbackTextLimit = 2000;
export const feedbackPageSize = 100;

export type AssemblyFeedbackOperation =
  | { operationId: string; kind: 'comment'; text: string }
  | { operationId: string; kind: 'ready' };

export type AssemblyFeedbackAuthor = { id: string; email: string };
export type AssemblyFeedbackReady = { operationId: string; createdAt: string; author: AssemblyFeedbackAuthor };
export type AssemblyFeedbackComment = AssemblyFeedbackReady & { text: string };

export type AssemblyFeedbackReceipt = {
  operationId: string;
  kind: AssemblyFeedbackOperation['kind'];
  assignmentId: string;
  revisionId: string;
  createdAt: string;
};

export type AssemblyFeedbackHistory = {
  assignmentId: string;
  revisionId: string;
  ready: AssemblyFeedbackReady | null;
  comments: AssemblyFeedbackComment[];
  nextBefore: string | null;
};

export type AssemblyProjectFeedback = {
  revisionId: string;
  assignments: { assignmentId: string; author: AssemblyFeedbackAuthor; ready: boolean; commentCount: number }[];
  nextBefore: string | null;
};
