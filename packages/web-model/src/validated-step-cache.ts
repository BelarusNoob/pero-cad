import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import type { WebTurnInput } from './planner.js';
import { userBrief } from './reference-context.js';

const TTL_MS = 60 * 60_000;
const MAX_ENTRIES = 128;
const MAX_BYTES = 1024 * 1024;
const MAX_ENTRY_BYTES = 128 * 1024;
const ENTRY_OVERHEAD = 512;
const providerFields = new Set([
  'publicnote', 'reasoning', 'reasoningcontent', 'reasoningdetails', 'reasoningtext', 'chainofthought',
  'thinking', 'thought', 'thoughts', 'analysis', 'toolcalls', 'choices', 'messages', 'providerid', 'modelid',
  'imageurl', 'imagedata', 'imagebytes', 'base64', 'responsebody',
]);
const messageRoles = new Set(['assistant', 'system', 'user', 'tool']);
const providerPartTypes = new Set([
  'analysis', 'reasoning', 'thinking', 'tool_call', 'tool_result', 'image_url', 'input_image', 'output_image',
]);

interface Entry {
  json: string;
  bytes: number;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

export interface ValidatedStepCache {
  get<T>(requestKey: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): T | undefined;
  /** Write the structured value after the caller has validated the CAD step. */
  put(requestKey: string, validated: unknown): void;
  key(toolName: string, system: string, parts: unknown[], schemaDescription: unknown): string;
}

const entries = new Map<string, Entry>();
let usedBytes = 0;

function digest(input: unknown): string {
  const hash = createHash('sha256');
  const parents = new Set<object>();
  function string(tag: string, value: string) {
    const encoding = /[\uD800-\uDFFF]/u.test(value) ? 'utf16le' : 'utf8';
    hash.update(tag + ':' + encoding + ':' + Buffer.byteLength(value, encoding) + ':');
    hash.update(value, encoding);
  }
  function append(value: unknown) {
    if (value === null || value === undefined) {
      hash.update(value === null ? 'null;' : 'undefined;');
    } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      string(typeof value, String(value));
    } else if (value instanceof Uint8Array) {
      hash.update('bytes' + value.byteLength + ':');
      hash.update(value);
    } else if (typeof value === 'object') {
      if (parents.has(value)) throw new TypeError('Циклическое значение ключа CAD-шага.');
      const proto = Object.getPrototypeOf(value);
      if (!Array.isArray(value) && proto !== Object.prototype && proto !== null)
        throw new TypeError('Ключ CAD-шага должен содержать данные JSON.');
      parents.add(value);
      if (Array.isArray(value)) {
        hash.update('array' + value.length + ':');
        for (const item of value) append(item);
      } else {
        const object = value as Record<string, unknown>;
        const keys = Object.keys(object).sort();
        hash.update('object' + keys.length + ':');
        for (const key of keys) {
          string('key', key);
          append(object[key]);
        }
      }
      parents.delete(value);
    } else {
      throw new TypeError('Ключ CAD-шага должен содержать данные JSON.');
    }
  }
  append(input);
  return hash.digest('hex');
}

function snapshot(value: unknown): { json: string; bytes: number } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const parents = new Set<object>();
  let chars = 0;
  function admissible(data: unknown, depth: number): boolean {
    chars += typeof data === 'string' ? data.length + 2 : Array.isArray(data) ? data.length + 2 : 1;
    if (chars > MAX_ENTRY_BYTES / 2 || depth > 64) return false;
    if (typeof data === 'string') return !/data:[^\s,;]+[;,]/i.test(data);
    if (data === null || data === undefined || typeof data === 'boolean') return true;
    if (typeof data === 'number') return Number.isFinite(data);
    if (typeof data !== 'object' || ArrayBuffer.isView(data) || parents.has(data) || 'toJSON' in data) return false;
    const array = Array.isArray(data);
    const proto = Object.getPrototypeOf(data);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
    const role = Object.getOwnPropertyDescriptor(data, 'role')?.value;
    const type = Object.getOwnPropertyDescriptor(data, 'type')?.value;
    if ((typeof role === 'string' && messageRoles.has(role)) ||
        (typeof type === 'string' && providerPartTypes.has(type))) return false;
    parents.add(data);
    const accepted = Object.keys(data).every((key) => {
      const field = Object.getOwnPropertyDescriptor(data, key);
      if (!array) chars += key.length + 3;
      return Boolean(field && 'value' in field && !providerFields.has(key.toLowerCase().replace(/[_-]/g, '')) &&
        admissible(field.value, depth + 1));
    });
    parents.delete(data);
    return accepted;
  }
  try {
    if (!admissible(value, 0)) return undefined;
    const json = JSON.stringify(value);
    const bytes = Math.max(json.length * 2, Buffer.byteLength(json)) + ENTRY_OVERHEAD;
    return bytes <= MAX_ENTRY_BYTES ? { json, bytes } : undefined;
  } catch {
    return undefined;
  }
}

function remove(key: string) {
  const entry = entries.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  usedBytes -= entry.bytes;
  entries.delete(key);
}

function remember(key: string, value: { json: string; bytes: number }) {
  remove(key);
  while (entries.size >= MAX_ENTRIES || usedBytes + value.bytes > MAX_BYTES)
    remove(entries.keys().next().value!);
  const expiresAt = Date.now() + TTL_MS;
  const timer = setTimeout(() => remove(key), TTL_MS).unref();
  entries.set(key, { ...value, expiresAt, timer });
  usedBytes += value.bytes;
}

export function makeValidatedStepCache(input: WebTurnInput, allowRead: boolean): ValidatedStepCache | undefined {
  const session = input.sessionId?.trim();
  if (!session) return undefined;
  const frame = digest([
    'cad-frame-v1', session, input.modelId ?? DEFAULT_WEB_MODEL, userBrief(input),
    input.images.map(image => [image.mimeType, image.name ?? '', image.contentHash ??
      createHash('sha256').update(image.data, 'base64').digest('hex')]),
  ]);
  const storageKey = (requestKey: string) => digest([frame, requestKey]);

  return {
    key: (toolName, system, parts, schemaDescription) =>
      digest(['cad-step-v1', frame, toolName, system, parts, schemaDescription]),
    get<T>(requestKey: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>) {
      if (!allowRead) return undefined;
      const key = storageKey(requestKey);
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt > Date.now()) {
        try {
          const validated = schema.safeParse(JSON.parse(entry.json));
          if (validated.success) {
            if (entries.get(key) !== entry) return undefined;
            entries.delete(key);
            entries.set(key, entry);
            return validated.data;
          }
        } catch {
          // A schema or migration can make a cached step unusable.
        }
      }
      if (entries.get(key) === entry) remove(key);
      return undefined;
    },
    put(requestKey, validated) {
      const value = snapshot(validated);
      if (value) remember(storageKey(requestKey), value);
    },
  };
}
