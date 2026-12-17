import { z } from 'zod';
import { editObjectsSchema, revisionEditsSchema, revisionOperationLimit } from './edit-plan.js';
import { id as sourceId } from './geometry-schema.js';

const operations = editObjectsSchema.shape.operations;
const { action, target, params, request } = operations.element.shape;
const sourceActions = new Set(['addSource', 'setParameters', 'removeSource']);
const rigidActions = new Set(['translate', 'rotate', 'moveTo', 'align', 'relocateMount']);

function buildSelectionSchema(maxOperations:number){
  const selection = z.object({
    action,
    kind: target.shape.kind,
    ids: z.array(target.shape.id).min(1).max(maxOperations),
    params,
    request,
  }).strict();

  return z.object({
    changes: z.array(selection).min(1).max(maxOperations),
  }).strict().superRefine(({ changes }, context) => {
    const count = changes.reduce((total, change) => total + change.ids.length, 0);
    if (count > maxOperations) context.addIssue({
      code: 'custom', path: ['changes'], message: `За одну правку можно выполнить не больше ${maxOperations} операций.`,
    });
    const rigidCount = changes.reduce((total, change) => total + (rigidActions.has(change.action) ? change.ids.length : 0), 0);
    for (const [changeIndex, change] of changes.entries()) {
      const path = ['changes', changeIndex, 'ids'];
      const listed = new Set(change.ids);
      const seen = new Set<string>();
      for (const [idIndex, id] of change.ids.entries()) {
        const alias = change.kind === 'part' ? /^([^/]+)\/(?:panel|solid)$/.exec(id)?.[1] : undefined;
        if (seen.has(id) || (alias && listed.has(alias) && sourceId.safeParse(alias).success)) context.addIssue({
          code: 'custom', path: [...path, idIndex], message: `Цель ${id} повторяется в этой выборке.`,
        });
        seen.add(id);
      }
      if (change.kind === 'group' && rigidActions.has(change.action) && rigidCount > 1) context.addIssue({
        code: 'custom', path, message: 'Для преобразования групп укажите одну цель: состав вложенных групп может пересекаться.',
      });
      if (change.action === 'relocateMount' && change.ids.length > 1) context.addIssue({
        code: 'custom', path, message: 'Для переноса крепления укажите одну цель с её собственной присадкой.',
      });
    }
  });
}
export const selectionEditSchema=buildSelectionSchema(operations._def.maxLength!.value);
const revisionSelection=buildSelectionSchema(revisionOperationLimit);

export function expandSelectionEdits(raw: unknown,mode:'individual'|'revision'='individual'): z.infer<typeof editObjectsSchema> {
  const { changes } = (mode==='revision'?revisionSelection:selectionEditSchema).parse(raw);
  return (mode==='revision'?revisionEditsSchema:editObjectsSchema).parse({
    operations: changes.flatMap(({ action, kind, ids, params, request }) => {
      const targetKind = kind === 'assembly' && !sourceActions.has(action) ? 'module' : kind;
      return ids.map(id => ({ action, target: { kind: targetKind, id }, params, ...(request!==undefined&&{request}) }));
    }),
  });
}
