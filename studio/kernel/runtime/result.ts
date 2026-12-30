import { z } from 'zod';
import {resolveDecor,type ResolvedDecor} from '../../library/finishes.js';
import { face, planeSchema } from '../../../packages/web-model/src/geometry-schema.js';

// Те же диапазон и точность, что в pero_geometry/profile.py и b3d-export.
const EPS = 1e-6;
const mm = z.number().finite().min(-1_000_000).max(1_000_000);
const size = mm.gt(EPS);
const point = z.tuple([mm, mm]);
const xyz = z.tuple([mm, mm, mm]);
const label = z.string().regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u).refine(value => value.trim() !== '');
const named = { id: label, name: label };
const link = { ...named, moduleId: label };
const part = { ...link, materialId: label, min: xyz, max: xyz, groupId: label.optional() };
const rotation = z.tuple([mm, mm, mm, mm]).refine(q => Math.abs(Math.hypot(...q) - 1) <= EPS);
const frame = z.object({ origin: xyz, rotation }).strict();
const motion = z.object({ origin: xyz, delta: xyz }).strict().refine(({ origin, delta }) =>
  Math.hypot(...delta) > EPS && delta.every((amount, axis) => Math.abs(origin[axis] + amount) <= 1_000_000));
const swing = z.object({origin:xyz,axis:xyz,angleDegrees:z.number().finite()}).strict()
  .refine(({origin,axis,angleDegrees})=>Math.hypot(...axis)>=1e-8 &&
    Math.abs(angleDegrees)>=.1 && Math.abs(angleDegrees)<=360 &&
    axis.every((v,i)=>Math.abs(origin[i]+v)<=1_000_000));
const group = z.object({...link,linearMotion:motion.optional(),rotationMotion:swing.optional()}).strict()
  .refine(g=>!!g.linearMotion!==!!g.rotationMotion);
type Point = z.infer<typeof point>;
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const endpoints = { start: point, end: point };
const outline = z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('line'), ...endpoints }).strict(),
  z.object({ type: z.literal('arc'), ...endpoints, center: point, clockwise: z.boolean() }).strict(),
])).min(2).refine(ring => ring.every((segment, i) => {
  const { start, end } = segment, next = ring[(i + 1) % ring.length].start;
  if (end[0] !== next[0] || end[1] !== next[1] || distance(start, end) <= EPS) return false;
  if (segment.type === 'line') return true;
  const radius = distance(start, segment.center);
  return radius > EPS && Math.abs(radius - distance(end, segment.center)) <= EPS;
}));
const opening = z.tuple([z.object({ type: z.literal('circle'), center: point, radius: size.gt(0.05) }).strict()]);
const index = z.number().int().nonnegative().safe();
const edge = z.object({
  contourIndex: index, segmentIndex: index, materialId: label, thickness: size, width: size.optional(),
}).strict();
const pocket = z.object({ name: label, center: point, diameter: size, depth: size, face }).strict();
const bend = z.object({
  center: point, outerRadius: size, thickness: size, startDegrees: mm, arcDegrees: size.lt(360),
}).strict().refine(b => b.outerRadius - b.thickness > EPS);
const panel = z.object({
  ...part, plane: planeSchema, contours: z.tuple([outline]).rest(opening).optional(),
  frame: frame.extend({ width: size, height: size, thickness: size }).optional(),
  bend: bend.optional(),
  edges: z.array(edge), holes: z.array(pocket).max(1024),grain:z.enum(['u','v']).optional(),
}).strict().refine(p => p.bend
  ? p.plane === 'xy' && !p.frame && !p.contours && p.edges.length === 0
  : !!p.contours && (!p.frame || p.plane === 'xy'));
const solid = z.object({
  ...part, frame, geometry: z.object({ kind: z.literal('turned'), profile: outline }).strict(),
}).strict();
const pitch=z.number().finite().min(.001).max(1_000_000);
const decor=z.object({
  id:z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
  rotationDeg:z.number().finite().optional(),scaleMm:pitch.optional(),scaleMmY:pitch.optional(),
}).strict();
const sceneSchema = z.object({
  units: z.literal('mm'), name: label, modules: z.array(z.object(named).strict()).min(1),
  materials: z.array(z.object({ ...named, color: z.string().regex(/^#[0-9A-Fa-f]{6}$/u),decor:decor.optional() }).strict()).min(1),
  panels: z.array(panel), solids: z.array(solid).min(1).optional(),
  groups: z.array(group).min(1).optional(), explicitGroupFrames: z.literal(true).optional(),
}).strict();

/** Формат Scene.build().scene для B3D. Здесь нет веб-ролей, сметы или обязательной ширины кромки. */
export type KernelScene = z.infer<typeof sceneSchema>;

const failure = z.object({
  ok: z.literal(false), error: z.string().min(1),
  code: z.enum(['syntax', 'geometry', 'build', 'runtime', 'input']).optional(),
  line: z.number().int().positive().safe().optional(),
}).strict();
const response = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), scene: sceneSchema }).strict(), failure,
]);

const reasons = {
  syntax: 'Ошибка синтаксиса программы.',
  geometry: 'Проверьте размеры, контуры и привязки деталей.',
  build: 'Не удалось построить модель. Проверьте функцию build и её параметры.',
  runtime: 'Не удалось выполнить программу построения.',
  input: 'Проверьте формат программы и параметров.',
};

// Программа может подменить текст исключения. Передаём только известные сообщения
// SDK без подстановки переменных, команд, имён файлов и содержимого исходника.
const missingDecor='Не удалось подтвердить декор по каталогу. Уточните ID через material_catalog';
const diagnostics = new Set([
  missingDecor,
  'В программе нужна функция build с именованными параметрами',
  'Функция build должна вернуть модель или описание сцены',
  'Пустая сцена', 'Повторный идентификатор детали', 'Неизвестный материал детали',
  'Повторный идентификатор материала', 'Цвет материала должен иметь формат #RRGGBB',
  'Число вне диапазона B3D', 'Размер должен быть положительным', 'Размер детали вне диапазона',
  'Плоскость должна быть xy, xz или yz', 'Для поворота нужен единичный кватернион',
  'Толщина должна быть меньше внешнего радиуса', 'Угол гиба должен быть меньше 360°',
  'Нулевая длина сегмента', 'Разрыв контура панели', 'Не удалось замкнуть контур',
  'Вырожденный контур или самопересечение', 'Начало и конец дуги должны лежать на одной окружности',
  'Границы контура не совпадают с положением и размерами панели',
  'Деталь должна образовать одно корректное тело', 'Круг должен целиком лежать внутри контура',
  'Круг должен лежать внутри развёртки гиба', 'Вырезы и выборки должны быть разнесены',
  'Круговые выборки должны быть разнесены', 'Недопустимая глубина выборки',
  'Кромка вне контура', 'Повторная кромка на сегменте', 'Неизвестный материал кромки',
  'Профиль пересекает ось вращения', 'Нулевой ход группы', 'Не найдены все детали подвижной группы',
]);

export class KernelBuildError extends Error {
  readonly code: keyof typeof reasons;
  readonly line?: number;

  constructor({ error, code = 'build', line }: z.infer<typeof failure>) {
    super(diagnostics.has(error) ? error + '.' : reasons[code]);
    this.name = 'KernelBuildError';
    this.code = code;
    this.line = line;
  }
}

function invalid(): never {
  throw new Error('Ядро вернуло некорректные данные модели.');
}

function checkPockets(panel: KernelScene['panels'][number]) {
  const { plane, frame, bend, holes, min, max } = panel;
  const [u, v, normal] = { xy: [0, 1, 2], xz: [0, 2, 1], yz: [1, 2, 0] }[plane];
  const thickness = bend?.thickness ?? frame?.thickness ?? (max[normal] - min[normal]);
  const width = bend ? bend.outerRadius * Math.PI * bend.arcDegrees / 180 : frame?.width ?? (max[u] - min[u]);
  const height = frame?.height ?? (max[v] - min[v]);
  const names = new Set<string>();
  for (const { name, center: [x, y], depth, diameter } of holes) {
    if (names.has(name) || depth > thickness + EPS ||
        Math.min(x, y, width - x, height - y) <= diameter / 2 + EPS) invalid();
    names.add(name);
  }
}

function checkReferences(scene: KernelScene) {
  const modules = new Set(scene.modules.map(m => m.id));
  const groups = scene.groups ?? [];
  const owners = new Map(groups.map(g => [g.id, g.moduleId]));
  const materials = new Map(scene.materials.map(m => [m.id, m]));
  if (modules.size !== scene.modules.length || materials.size !== scene.materials.length ||
      !!scene.groups !== !!scene.explicitGroupFrames || owners.size !== groups.length ||
      groups.some(g => !modules.has(g.moduleId))) invalid();

  const ids = new Set<string>(), moving = new Set<string>();
  const bandColors = new Map<string, string>();
  for (const part of [...scene.panels, ...scene.solids ?? []]) {
    if (ids.has(part.id) || !modules.has(part.moduleId) || !materials.has(part.materialId) ||
        part.max.some((high, axis) => high - part.min[axis] <= EPS)) invalid();
    ids.add(part.id);
    if (part.groupId) {
      if (owners.get(part.groupId) !== part.moduleId) invalid();
      moving.add(part.groupId);
    }
    if ('geometry' in part) continue;
    checkPockets(part);
    const assigned = new Set<string>();
    for (const edge of part.edges) {
      const { contourIndex, segmentIndex } = edge;
      const key = `${contourIndex}:${segmentIndex}`;
      const material = materials.get(edge.materialId);
      if (!material || !part.contours?.[contourIndex]?.[segmentIndex] || assigned.has(key)) invalid();
      assigned.add(key);
      // B3D сохраняет для кромки только имя материала.
      const color = material.color.toUpperCase();
      if (bandColors.has(material.name) && bandColors.get(material.name) !== color) invalid();
      bandColors.set(material.name, color);
    }
  }
  if (!ids.size || moving.size !== owners.size) invalid();
  return ids.size;
}

// У JSON.parse побеждает последнее значение ключа. Считаем разделители полей вне
// строк, включая ключи с экранированием, затем сверяем с уже проверенной структурой.
function countFields(line: string) {
  let count = 0, quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (quoted && line[i] === '\\') i++;
    else if (line[i] === '"') quoted = !quoted;
    else if (!quoted && line[i] === ':') count++;
  }
  return count;
}

function parsedFields(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  let count = 0;
  const array = Array.isArray(value);
  for (const child of Object.values(value)) count += (array ? 0 : 1) + parsedFields(child);
  return count;
}

function decode(raw: Buffer) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
    const line = text.replace(/\r?\n$/u, '');
    if (/[\r\n]/u.test(line)) invalid();
    // Прерываем разбор на первом нарушении, без накопления ошибок по всему массиву.
    const data = response.parse(JSON.parse(line), { errorMap: invalid });
    if (countFields(line) !== parsedFields(data)) invalid();
    return data;
  } catch {
    return invalid();
  }
}

export function parseKernelResult(raw: Buffer): { scene: KernelScene; info: { partCount: number } } {
  const result = decode(raw);
  if (!result.ok) throw new KernelBuildError(result);
  const { scene } = result;
  // Запрашиваем именно карточку, которую выбрала модель. Не доверяем
  // переданным вместе с её ID названию, артикулу или резервному цвету.
  const cards=new Map<string,ResolvedDecor>();
  for(const material of scene.materials){
    const choice=material.decor;
    if(!choice)continue;
    let card=cards.get(choice.id);
    if(!card){
      // Импортёр GLB обрабатывает до 64 разных изображений в одном файле.
      if(cards.size>=64)invalid();
      try{card=resolveDecor({id:choice.id});}
      catch{throw new KernelBuildError({ok:false,code:'input',error:missingDecor});}
      cards.set(choice.id,card);
    }
    const angle=choice.rotationDeg??card.texture.rotationDeg;
    material.name=card.name;
    material.color=card.color;
    material.decor={id:choice.id,rotationDeg:((angle%360)+360)%360,
      scaleMm:choice.scaleMm??card.texture.scaleMm,scaleMmY:choice.scaleMmY??card.texture.scaleMmY};
  }
  return { scene, info: { partCount: checkReferences(scene) } };
}
