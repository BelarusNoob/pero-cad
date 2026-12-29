import { isDeepStrictEqual as same } from 'node:util';
import { drawerBoxSchema, type DrawerBox } from '../../../../scripts/approval3d/drawer-box.mjs';
import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { checkApproval } from './approval3d-ai.js';
import { checkRecipe } from './approval3d-ai-preserve.js';
import { checkDrawerPanels, drawerProfiles, readRecipeSpec, type Recipe } from './approval3d-ai-recipe.js';
import { assertRequirements, rejectDrawerGrooves, type ApprovalRequirements } from './approval3d-requirements.js';
import { WebError } from './types.js';

const clarify = () => new WebError(422,
  'Задайте одну конструкцию для всех ящиков. Уточните схему дна и замеры в форме «Короба ящиков». Другие правки отправьте отдельно.');
const decimal = new Intl.NumberFormat('en-US', { useGrouping: false, maximumSignificantDigits: 21 }).format;
export const drawerBoxNote = 'Изменить короба всех ящиков';

export function parseDrawerBoxCommand(text: string): DrawerBox | undefined {
  const note = text.toLowerCase().replace(/ё/gu, 'е').trim().replace(/\s+/gu, ' ').replace(/[.!]$/u, '');
  rejectDrawerGrooves(note);
  if (!/все ящики *:|глубина короба|подъем дна|дно (?:вкладное|накладное)/u.test(note)) return;
  if (!/^все ящики *:/u.test(note)) throw clarify();
  const values: Partial<DrawerBox> = {};
  const labels = {
    'стенки': 'wallMm', 'дно накладное': 'bottomMm', 'дно вкладное': 'bottomMm',
    'подъем дна': 'riseMm', 'зазор сбоку': 'gapMm', 'глубина короба': 'depthMm',
    'ход': 'travelMm', 'высота боковины': 'heightMm',
  } as const;
  for (const piece of note.slice(note.indexOf(':') + 1).split(/, *(?=\p{L})/u)) {
    if (piece.trim() === 'без пазов') continue;
    const match = /^([\p{L} ]+) (\d+(?:[.,]\d+)?) *(?:мм|mm)$/u.exec(piece.trim());
    if (!match || !Object.hasOwn(labels, match[1])) throw clarify();
    const key = labels[match[1] as keyof typeof labels];
    const digits = match[2].replace(',', '.').replace(/^0+(?=\d)/u, '').replace(/(\.\d*?)0+$/u, '$1').replace(/\.$/u, '');
    const size = Number(digits);
    if (values[key] !== undefined || decimal(size) !== digits) throw clarify();
    values[key] = size;
    if (key === 'bottomMm') values.bottom = match[1] === 'дно накладное' ? 'overlay' : 'insetRear';
  }
  if (values.bottom === 'overlay') values.riseMm ??= 0;
  const parsed = drawerBoxSchema.safeParse(values);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue.code === 'custom') throw new WebError(422, issue.message);
    throw clarify();
  }
  return parsed.data;
}

type Model = { spec: unknown; scene: ApprovalScene; recipe?: unknown };

export function canEditDrawerBox(recipe: unknown, scene: ApprovalScene) {
  const input = recipe as Recipe | undefined;
  const desk = input?.desk;
  return (input?.kind === 'case' || input?.kind === 'desk' && !desk?.perpendicular && (!desk?.wing || desk.wing === 'none'))
    && scene.motions.some(motion => motion.kind === 'slide');
}

function freeMotion(warnings: readonly string[]) {
  if (warnings.some(text => !/^Проверьте габарит по оси [XYZ] от 0 до /u.test(text)))
    throw new WebError(422, 'Проверьте пересечения деталей и свободный ход ящиков.');
}

// Проверка всех копий до записи, при последующем чтении и перед выгрузкой.
// Старые модели без замеров проходят по прежним правилам.
export function checkDrawerBoxes({ spec, scene, recipe }: Model, requirements?: ApprovalRequirements | null, fromFile = false) {
  const rows = drawerProfiles(spec);
  const stated = (recipe as Recipe)?.drawerBox;
  // В локальной папке достаточно одного recipe.json. На сервере наличие
  // тех же значений в задании редакции обязательно.
  const measured = requirements?.drawerBox ?? (fromFile ? stated : undefined);
  if (measured === undefined && stated === undefined && rows.every(value => value === undefined)) return;
  if (!measured || !drawerBoxSchema.safeParse(measured).success || !same(stated, measured)
      || rows.some(value => !same(value, measured)) || !canEditDrawerBox(recipe, scene))
    throw new WebError(422, 'Сверьте схему и замеры всех коробов с выбранным рецептом. Настройки ящиков расходятся.');
  const actual = checkApproval(spec, freeMotion);
  if (!same(actual.scene, scene))
    throw new WebError(422, 'Сохранённая сцена расходится с моделью. Проверьте ящики и их открывание.');
  checkRecipe(actual, recipe);
  checkDrawerPanels(scene, measured);
}

// Менять разрешено только габариты и положение досок короба, наличие
// передней планки и длину хода. Рамки, ручки и сам фасад сверяем целиком.
function retained(scene: ApprovalScene) {
  const slides = new Set(scene.motions.filter(m => m.kind === 'slide').map(m => m.id));
  const parts = scene.parts.flatMap(part => {
    const { motion, center, size, radius, ...rest } = part;
    if (!motion || !slides.has(motion)) return [part];
    if (part.id === motion + '.front') return [];
    return [(['left', 'right', 'back', 'bottom'].some(key => part.id === motion + '.' + key)) ? { ...rest, motion } : part];
  });
  const motions = scene.motions.map(m => m.kind === 'slide' ? { ...m, delta: m.delta.map(Math.sign) } : m);
  return {
    ...scene, parts: new Map(parts.map(p => [p.id, p])), motions: new Map(motions.map(m => [m.id, m])),
  };
}

export function changeDrawerBoxes(source: Model, requirements: ApprovalRequirements) {
  if (!requirements.drawerBox || !canEditDrawerBox(source.recipe, source.scene))
    throw new WebError(422, 'Выберите редакцию прямого изделия с ящиками и проверяемым рецептом.');
  const current = checkApproval(source.spec);
  if (!same(current.scene, source.scene)) throw new WebError(422, 'Проверьте исходную сцену и открывание ящиков.');
  checkRecipe(current, source.recipe);
  const recipe = { ...source.recipe as Recipe, drawerBox: requirements.drawerBox };
  let rebuilt;
  try {
    rebuilt = readRecipeSpec(recipe);
  } catch (error) {
    throw new WebError(422, 'Проверьте размеры коробов. ' + (error instanceof Error ? error.message.slice(0, 300) : ''));
  }
  const next = checkApproval({ ...current.spec, parts: rebuilt.parts, motions: rebuilt.motions }, freeMotion);
  checkDrawerPanels(next.scene, requirements.drawerBox);
  if (!same(retained(current.scene), retained(next.scene)))
    throw new WebError(422, 'При этих замерах нельзя сохранить остальные детали, отделку и направление открывания.');
  assertRequirements(next.scene, requirements);
  next.answer = 'Короба всех ящиков пересчитаны. Направляющие, крепление и присадку нужно проверить отдельно.\n' + next.answer;
  return { ...next, recipe };
}
