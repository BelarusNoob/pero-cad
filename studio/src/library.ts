import { addEntry, initialSession, isSession, type Session } from './session';
import type { Finish } from './types';

const storageKey = 'pero.studio.samples.1';
export type Item = { id: string; title: string; brief: string; session: Session };
export type Library = { active: string; items: Item[] };

export function sample(index: number, brief: string, value: Finish, notes: string[]) {
  const session = initialSession();
  session.versions[0].finish = value;
  return {
    id: String(index),
    title: index === 1 ? 'Комод «Линия»' : 'Комод «Линия», вариант ' + index,
    brief,
    session: notes.reduce((state, text) => addEntry(state, text, []), session),
  };
}

function valid(data: unknown): data is Library {
  if (
    !data ||
    typeof data !== 'object' ||
    !('items' in data) ||
    !Array.isArray(data.items) ||
    !('active' in data) ||
    typeof data.active !== 'string'
  )
    return false;
  const ids = new Set<string>();
  for (const row of data.items) {
    if (
      !row ||
      typeof row.id !== 'string' ||
      ids.has(row.id) ||
      typeof row.title !== 'string' ||
      typeof row.brief !== 'string' ||
      !isSession(row.session)
    )
      return false;
    ids.add(row.id);
  }
  return ids.has(data.active);
}

const unavailable = 'Хранилище недоступно. Новые изменения останутся только в этой вкладке.';
const corrupted =
  'Не удалось прочитать историю. Исходная запись сохранена. Изменения остаются в этой вкладке.';
const stale = 'В другой вкладке история уже изменилась. Новые правки останутся в этой вкладке.';

export function openLibrary() {
  const initial = sample(
    1,
    'Нужен комод из дуба с шестью ящиками. Хочу рифлёные фасады и тонкие чёрные ручки.',
    'oak',
    [],
  );
  let state: Library = { active: initial.id, items: [initial] };
  let snapshot: string | null = null;
  let warning = '';
  try {
    snapshot = localStorage.getItem(storageKey);
    if (snapshot !== null) {
      warning = corrupted;
      const parsed: unknown = JSON.parse(snapshot);
      if (valid(parsed)) {
        state = parsed;
        warning = '';
      }
    }
  } catch {
    if (snapshot === null) warning = unavailable;
  }

  function write(library: Library) {
    if (localStorage.getItem(storageKey) !== snapshot) return stale;
    const next = JSON.stringify(library);
    localStorage.setItem(storageKey, next);
    snapshot = next;
    return '';
  }

  return {
    state,
    warning,
    async save(library: Library) {
      if (warning || library === state) return warning;
      try {
        return navigator.locks
          ? await navigator.locks.request(storageKey, () => write(library))
          : write(library);
      } catch {
        return unavailable;
      }
    },
  };
}
