import { z } from 'zod';
import { webSpecSchema } from './spec.js';
import { storageCompositionSchema } from './storage-composition.js';

function knownPath(schema: z.ZodTypeAny, path: readonly (string | number)[], at = 0): boolean {
  if (at === path.length) return true;
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return knownPath(schema.unwrap(), path, at);
  if (schema instanceof z.ZodDefault) return knownPath(schema.removeDefault(), path, at);
  if (schema instanceof z.ZodEffects) return knownPath(schema.innerType(), path, at);
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion)
    return schema.options.some((branch: z.ZodTypeAny) => knownPath(branch, path, at));
  const key = path[at];
  if (schema instanceof z.ZodObject)
    return typeof key === 'string' && Object.hasOwn(schema.shape, key) && knownPath(schema.shape[key], path, at + 1);
  if (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key > 9999) return false;
  if (schema instanceof z.ZodArray) return knownPath(schema.element, path, at + 1);
  return schema instanceof z.ZodTuple && key < schema.items.length && knownPath(schema.items[key], path, at + 1);
}

function declaredIssue(error: z.ZodError, schemas: readonly z.ZodTypeAny[]) {
  return error.issues.find(({ path }) => path.length > 0 && path.length <= 16 &&
    schemas.some(schema => knownPath(schema, path)));
}

export function declaredSchemaPath(error: unknown, ...schemas: z.ZodTypeAny[]): string | undefined {
  return error instanceof z.ZodError ? declaredIssue(error, schemas)?.path.join('.') : undefined;
}

function userMessage(field: string) {
  if (/\.(?:fixedHeights|drawerHeights|frontHeight|upperFrontSeam)(?:\.\d+)?$/u.test(field))
    return 'Не удалось согласовать высоты фасадного ряда. Проверьте высоту отсека и отметки стыков фасадов.';
  if (/^(?:blocks|modules)\.\d+\.(?:(?:bays\.\d+\.)?(?:zones\.\d+\.)?|topTier\.)(?:width|height|depth|plinth)$/u.test(field))
    return 'Не удалось согласовать размерную цепочку. Проверьте габариты корпуса и размеры его секций.';
  if (/^blocks\.\d+\.faces\.\d+\.(?:bbox|count|repeat|pull\.bbox)(?:\.|$)/u.test(field))
    return 'Не удалось согласовать количество и положение фасадов. Уточните их границы и видимые стыки на общем виде.';
  if (/^blocks\.\d+\.pockets(?:\.|$)/u.test(field))
    return 'Не удалось согласовать размеры ниши. Уточните границы проёма и положение задней стенки.';
  if (/^accessories\.\d+\.(?:bbox|parentId|pocketId|depthMm)(?:\.|$)/u.test(field))
    return 'Не удалось привязать отдельную деталь к корпусу. Укажите её границы и место крепления на общем виде.';
  if (/^blocks\.\d+\.(?:bbox|dimensions)(?:\.|$)/u.test(field))
    return 'Не удалось согласовать наружные границы корпуса. Уточните его габариты или отметьте границы на общем виде.';
  if (/^(?:visualImage|sources)(?:\.|$)/u.test(field))
    return 'Не удалось связать разметку с общим видом изделия. Укажите нужный снимок.';
}

/** Read only categories and statically declared CAD keys. Dynamic keys and error payloads can contain private data. */
export function cadSchemaDiagnostic(error: unknown, ...observationSchemas: z.ZodTypeAny[]): { issue: string; field?: string; text?: string } | undefined {
  if (!(error instanceof z.ZodError)) return;
  const located = declaredIssue(error, [storageCompositionSchema, webSpecSchema, ...observationSchemas]);
  const code = (located ?? error.issues[0])?.code;
  const issue = typeof code === 'string' && Object.hasOwn(z.ZodIssueCode, code) ? 'schema-' + code.replaceAll('_', '-') : 'schema-invalid';
  const field = located?.path.join('.');
  return field ? { issue, field, text: userMessage(field) } : { issue };
}
