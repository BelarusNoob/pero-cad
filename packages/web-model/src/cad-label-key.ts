const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const uuidPattern = new RegExp(`^${uuid}$`, 'u');
const keyPattern = new RegExp(`^([po])\\.(${uuid})\\.(${uuid})\\.([0-9a-f]{32})$`, 'u');
const keyLength = 108;

export type ParsedCadLabelKey = { kind: 'part' | 'offcut'; projectId: string; revisionId: string; id: string };

export function isCadLabelUuid(value: string): boolean {
  return value.length === 36 && uuidPattern.test(value);
}

export function parseCadLabelKey(key: unknown): ParsedCadLabelKey | undefined {
  if (typeof key !== 'string' || key.length !== keyLength) return undefined;
  const match = keyPattern.exec(key);
  if (!match) return undefined;
  const [, prefix, projectId, revisionId, id] = match;
  return { kind: prefix === 'p' ? 'part' : 'offcut', projectId, revisionId, id };
}
