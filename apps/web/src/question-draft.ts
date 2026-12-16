import type { PlannerAiSelection } from '../../../packages/web-model/src/planner-ai-types';

export function restoreSelection(saved: PlannerAiSelection | undefined, blocks: string[], openings: string[]): PlannerAiSelection {
  if (saved?.blockId && blocks.includes(saved.blockId)) return { blockId: saved.blockId, partId: saved.partId };
  if (saved?.openingId && openings.includes(saved.openingId)) return { openingId: saved.openingId, partId: saved.partId };
  return {};
}

// Черновик видит только вкладка с текущей редакцией. Здесь нет байтов фотографий.
const prefix = 'pero:clarify:';

export function readQuestionDraft<T>(key: string): T | undefined {
  try {
    const raw = sessionStorage.getItem(prefix + key);
    if (raw) return JSON.parse(raw);
  } catch { /* В приватном окне остаётся состояние React. */ }
}

export function saveQuestionDraft(key: string, value?: unknown) {
  try {
    if (value === undefined) sessionStorage.removeItem(prefix + key);
    else sessionStorage.setItem(prefix + key, JSON.stringify(value));
  } catch { /* Недоступное хранилище не мешает ответить. */ }
}

export function clearQuestionDrafts() {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(prefix)) sessionStorage.removeItem(key);
  } catch { /* Хранилище недоступно. */ }
}
