import { z } from 'zod';
import { coordinate, hole, id, millingSchema, scalar, segment, size, title, vec3 } from './geometry-schema.js';

const targetKind = z.enum(['part', 'group', 'module']);
const stableId = z.string().regex(/^[A-Za-z0-9_.~:/-]{1,256}$/);
export const sceneEditTargetSchema = z.object({ kind: targetKind, id: stableId }).strict();
const panelTarget = z.object({ kind: z.literal('part'), id: stableId }).strict();
const mountingTarget = z.object({ kind: z.enum(['part', 'group']), id: stableId }).strict();
const anchor = z.enum(['min', 'center', 'max']);
const coordinateVector = z.tuple([coordinate, coordinate, coordinate]);
const namedHole = hole.extend({ name: title.optional() });
const edgeAddress=z.tuple([z.number().int().nonnegative(),z.number().int().nonnegative()]);
export const sceneEditTextureSchema = z.object({
  image: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  rotationDeg: scalar.optional(),
  scaleMm: size.optional(),
  scaleMmY: size.optional(),
}).strict();

function edit<A extends string, S extends z.ZodRawShape>(action: A, fields: S) {
  return z.object({ action: z.literal(action), target: sceneEditTargetSchema, ...fields }).strict();
}
function panelEdit<A extends string, S extends z.ZodRawShape>(action: A, fields: S) {
  return edit(action, { target: panelTarget, ...fields });
}

export const sceneEditSchema = z.discriminatedUnion('action', [
  edit('translate', { delta: coordinateVector }),
  edit('moveTo', { point: coordinateVector, anchor: anchor.optional() }),
  edit('align', {
    axis: z.enum(['x', 'y', 'z']), anchor,
    to: z.union([
      z.object({ coordinate }).strict(),
      z.object({ target: sceneEditTargetSchema, anchor, offset: coordinate.optional() }).strict(),
    ]),
  }),
  edit('rotate', { axis: vec3, angleDeg: scalar, pivot: coordinateVector }),
  edit('relocateMount', {
    target: mountingTarget,
    host: stableId,
    holeIndices: z.array(z.number().int().nonnegative()).min(1),
    deltaUV: z.tuple([coordinate, coordinate]),
    fasteners: z.array(mountingTarget).optional(),
  }),
  edit('setMaterial', { materialId: id }),
  edit('setAppearance', {
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    texture: sceneEditTextureSchema.optional(),
  }),
  panelEdit('setEdge', {
    selector: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('segment'), contourIndex: z.number().int().nonnegative().optional(),
        segmentIndex: z.number().int().nonnegative() }).strict(),
      z.object({ kind: z.literal('side'), side: z.enum(['bottom', 'right', 'top', 'left']) }).strict(),
    ]),
    edge: z.object({ materialId: id, thickness: size, width: size.optional() }).strict().nullable(),
  }),
  panelEdit('resizePanel', {
    size: z.object({ u: size.optional(), v: size.optional(), thickness: size.optional() }).strict(),
    anchor: anchor.optional(),
  }),
  panelEdit('treatCorners', {
    corners: z.array(z.enum(['bottom-left', 'bottom-right', 'top-left', 'top-right'])).min(1).max(4),
    treatment: z.enum(['round', 'chamfer']), size,
  }),
  panelEdit('replaceContours', { contours: z.array(z.array(segment).min(1)).min(1),
    edgeMap:z.array(z.object({from:edgeAddress,to:z.array(edgeAddress).min(1)}).strict()).optional() }),
  panelEdit('addHole', { hole: namedHole }),
  panelEdit('replaceHoles', { holes: z.array(namedHole) }),
  panelEdit('addMilling', { operation: millingSchema }),
  panelEdit('replaceMilling', { operations: z.array(millingSchema) }),
]);

export type SceneEdit = z.infer<typeof sceneEditSchema>;
export type SceneEditTarget = z.infer<typeof sceneEditTargetSchema>;
export type PanelEdit = Extract<SceneEdit, {
  action: 'setEdge' | 'resizePanel' | 'treatCorners' | 'replaceContours' | 'addHole' |
    'replaceHoles' | 'addMilling' | 'replaceMilling';
}>;

type Descriptor = {
  action: SceneEdit['action'];
  targets: readonly SceneEditTarget['kind'][];
  summary: string;
  partConstraint?: 'panel' | 'flat-panel' | 'flat-rectangle';
  constraints?: string[];
};
const objects = ['part', 'group', 'module'] as const;
const part = ['part'] as const;
export const sceneEditOperations: Descriptor[] = [
  { action: 'translate', targets: objects, summary: 'Перенести на заданный вектор в мировых миллиметрах.' },
  { action: 'moveTo', targets: objects, summary: 'Совместить заданную опору габарита с мировой точкой.' },
  { action: 'align', targets: objects, summary: 'Выровнять опору габарита по мировой оси или относительно другого объекта.' },
  { action: 'rotate', targets: objects, summary: 'Повернуть в мире вокруг точки и оси.', constraints: ['Гнутые детали поворачиваются вокруг вертикальной оси Y.'] },
  { action: 'relocateMount', targets: ['part', 'group'], summary: 'Сместить крепление и его существующую присадку вдоль плоскости или развёртки панели.',
    constraints: ['Укажите основание, индексы отверстий и все детали крепления. Детали и панель должны оставаться на общей траектории.'] },
  { action: 'setMaterial', targets: objects, summary: 'Подставить материал из каталога или списка материалов текущей сцены.' },
  { action: 'setAppearance', targets: objects, summary: 'Назначить цвет или текстуру выбранным деталям.' },
  { action: 'setEdge', targets: part, partConstraint: 'panel', summary: 'Поставить, заменить или снять кромку с одного участка контура.' },
  { action: 'resizePanel', targets: part, partConstraint: 'flat-rectangle', summary: 'Изменить U, V или толщину с сохранением заданной опоры.' },
  { action: 'treatCorners', targets: part, partConstraint: 'flat-rectangle', summary: 'Скруглить углы контура или срезать их фаской.' },
  { action: 'replaceContours', targets: part, partConstraint: 'flat-panel', summary: 'Задать новый контур и вырезы в существующей локальной рамке.' },
  { action: 'addHole', targets: part, partConstraint: 'panel', summary: 'Добавить круглую выборку на выбранной стороне панели.' },
  { action: 'replaceHoles', targets: part, partConstraint: 'panel', summary: 'Заменить список круглых выборок панели.' },
  { action: 'addMilling', targets: part, partConstraint: 'panel', summary: 'Добавить профильную фрезеровку с собственной траекторией.' },
  { action: 'replaceMilling', targets: part, partConstraint: 'panel', summary: 'Заменить список профильных фрезеровок панели.' },
];
