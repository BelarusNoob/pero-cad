import { finishes, partNames, type Finish } from './types.js';

export type Revision = {
  id: number;
  parent: number | null;
  finish: Finish;
  accents: Record<string, Finish>;
  targets: string[];
  note: string;
};

export type Entry = { id: number; revision: number; text: string; targets: string[] };
export type Session = { current: number; versions: Revision[]; entries: Entry[] };

export function initialSession(): Session {
  return {
    current: 1,
    versions: [{
      id: 1, parent: null, finish: 'oak', accents: {}, targets: [], note: 'Первоначальный вариант',
    }],
    entries: [],
  };
}

function isPart(key: unknown): key is string {
  return typeof key === 'string' && Object.hasOwn(partNames, key);
}

function canFinish(key: string) {
  return key !== 'legs' && isPart(key);
}

export function changeFinish(s: Session, targets: string[], value: Finish, note: string): Session {
  const current = s.versions[s.current - 1];
  const parts = [...new Set(targets.filter(canFinish))];
  if (targets.length) {
    if (parts.every(part => (current.accents[part] ?? current.finish) === value)) return s;
  } else if (current.finish === value && !Object.keys(current.accents).length) return s;

  const finish = targets.length ? current.finish : value;
  const accents = targets.length ? { ...current.accents } : {};
  for (const part of parts) {
    if (value === finish) delete accents[part];
    else accents[part] = value;
  }
  const id = s.versions.length + 1;
  const revision = { id, parent: s.current, finish, accents, targets: parts, note };
  return { ...s, current: id, versions: [...s.versions, revision] };
}

export function switchVersion(s: Session, id: number): Session {
  if (s.current === id || !hasRevision(id, s.versions.length)) return s;
  return { ...s, current: id };
}

export function addEntry(s: Session, text: string, targets: string[]): Session {
  const parts = [...new Set(targets.filter(isPart))];
  const message = text.trim();
  if (!message || (targets.length && !parts.length)) return s;
  const entry = { id: s.entries.length + 1, revision: s.current, text: message, targets: parts };
  return { ...s, entries: [...s.entries, entry] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFinish(value: unknown) {
  return finishes.some(finish => finish === value);
}

function hasRevision(id: unknown, count: number) {
  return typeof id === 'number' && Number.isInteger(id) && id >= 1 && id <= count;
}

export function isSession(data: unknown): data is Session {
  if (!isRecord(data) || !Array.isArray(data.versions) || !Array.isArray(data.entries)) return false;
  const { versions, entries } = data;
  return hasRevision(data.current, versions.length) &&
    versions.every((v, index) =>
      isRecord(v) && v.id === index + 1 &&
      (index === 0 ? v.parent === null : hasRevision(v.parent, index)) &&
      isFinish(v.finish) && typeof v.note === 'string' &&
      Array.isArray(v.targets) && v.targets.every(canFinish) &&
      isRecord(v.accents) && Object.entries(v.accents).every(([part, value]) => canFinish(part) && isFinish(value))
    ) &&
    entries.every((entry, index) =>
      isRecord(entry) && entry.id === index + 1 && hasRevision(entry.revision, versions.length) &&
      typeof entry.text === 'string' && !!entry.text.trim() &&
      Array.isArray(entry.targets) && entry.targets.every(isPart)
    );
}

export function restoreSession(json: string | null): Session {
  if (!json) return initialSession();
  try {
    const data: unknown = JSON.parse(json);
    return isSession(data) ? data : initialSession();
  } catch {
    return initialSession();
  }
}
