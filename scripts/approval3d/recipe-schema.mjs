import { z } from 'zod'
import { drawerBoxSchema } from './drawer-box.mjs'
import { controlDimensionsSchema } from './geometry-controls.mjs'
import { sectionAxesSchema } from './section-axes-layout.mjs'

const number = z.number().finite()
const length = number.positive()
const text = z.string().trim().min(1)
const color = z.string().regex(/^#[0-9a-f]{6}$/i)
const finish = z.enum(['body', 'front', 'top', 'base', 'inside', 'handle'])
const source = z.enum(['confirmed', 'calculated', 'assumed'])
const ornament = z.enum(['diamond', 'none']).optional()
const style = {
  ornament,
  handle: z.enum(['none', 'knob', 'bar', 'edge', 'inset']).optional(),
  handleCount: number.int().min(1).max(2).optional(),
  handleAt: z.enum(['top', 'center', 'bottom']).optional(),
  frame: z.boolean().optional()
}
const column = z.object({
  weight: length.default(1),
  across: number.int().min(1).max(32).optional(),
  type: z.enum(['drawers', 'open', 'left', 'right', 'pair', 'panel']),
  count: number.int().nonnegative().max(100).optional(),
  ...style
}).strict().refine(c => c.count !== 0 || !['drawers', 'open'].includes(c.type), {path: ['count']})
  .refine(c => c.type !== 'panel' || (c.count ?? 1) === 1, {path: ['count']})
  .refine(c => !['panel', 'open'].includes(c.type) || (c.handle ?? 'none') === 'none', {path: ['handle']})
  .refine(c => c.type !== 'open' || c.ornament !== 'diamond', {path: ['ornament']})
  .refine(c => c.handleCount === undefined || c.type === 'drawers', {path: ['handleCount']})
const band = z.object({
  weight: length.default(1), columns: z.array(column).min(1).max(100),
  colors: z.object({front: color}).strict().optional(), frontWood: z.boolean().optional(),
  ...style
}).strict()
const desk = z.object({
  pedestal: z.enum(['left', 'right', 'both', 'none']).default('none'),
  pedestalWidth: length.optional(), topDepth: length.optional(), thickness: length.optional(),
  perpendicular: z.boolean().optional(), pedestalHeight: length.optional(), topInset: number.nonnegative().optional(),
  wing: z.enum(['none', 'left', 'right']).default('none'),
  wingWidth: length.optional(), bevel: number.nonnegative().optional(), outerBevel: number.nonnegative().optional(),
  support: z.enum(['none', 'panel', 'legs', 'metal', 'splayed']).default('none'),
  rail: z.boolean().optional()
}).strict()

const recipe = z.object({
  drawerBox: drawerBoxSchema.optional(),
  controlDimensions: controlDimensionsSchema.optional(),
  sectionAxes: sectionAxesSchema.optional(),
  name: text, kind: z.enum(['case', 'desk']), size: z.tuple([length, length, length]),
  carcassThicknessMm: length.max(1_000_000).optional(),
  depthToBody: z.boolean().optional(), depthToFront: z.boolean().optional(), frontDepth: length.optional(),
  confirmedBodyDepth: length.optional(), confirmedFrontDepth: length.optional(), confirmedOverallDepth: length.optional(),
  colors: z.record(finish, color).default({}),
  wood: z.array(finish).default([]),
  base: z.enum(['none', 'plinth', 'feet', 'tapered']).default('none'),
  baseHeight: number.nonnegative().optional(),
  top: z.enum(['none', 'flush', 'overhang']).default('flush'),
  sideFrame: z.boolean().optional(), sideOrnament: ornament, cornerOrnament: ornament,
  ...style,
  bands: z.array(band).max(100).default([]), desk: desk.optional(),
  view: z.object({azimuth: number.min(-Math.PI).max(Math.PI), elevation: number.min(-Math.PI / 2).max(Math.PI / 2)}).strict().optional(),
  dimensionSources: z.object({width: source, height: source, depth: source}).partial().strict().optional(),
  assumptions: z.array(text).optional(), questions: z.array(text).optional()
}).strict()

export function parseRecipe(value) {
  const result = recipe.safeParse(value)
  if (!result.success) throw new Error(result.error.issues.map(issue => {
    if (issue.path[0] === 'drawerBox') return issue.code === 'custom' ? issue.message : 'Проверьте схему и размеры короба ящика'
    if (issue.path[0] === 'controlDimensions') return 'Проверьте контрольные размеры в ' + issue.path.join('.')
    if (issue.path[0] === 'sectionAxes') return 'Проверьте оси секций в ' + issue.path.join('.') + '. Нужны уникальные ряды и возрастающие координаты в миллиметрах.'
    const field = issue.code === 'unrecognized_keys' ? [...issue.path, ...issue.keys] : issue.path
    return 'Проверьте поле ' + (field.join('.') || 'изделия')
  }).join('\n'))
  const input = result.data
  if (input.depthToBody && input.depthToFront) throw new Error('Используйте только одно из полей depthToFront и depthToBody')
  if (input.depthToFront && input.frontDepth !== undefined) throw new Error('Используйте только одно из полей depthToFront и frontDepth')
  if (input.depthToBody && input.confirmedBodyDepth !== undefined && Math.abs(input.size[2] - input.confirmedBodyDepth) > 0.01)
    throw new Error('Глубина без ручек в confirmedBodyDepth расходится с размером в size')
  const plane = input.depthToFront ? input.size[2] : input.frontDepth
  if (plane !== undefined && input.confirmedFrontDepth !== undefined && Math.abs(plane - input.confirmedFrontDepth) > 0.01)
    throw new Error('Глубина до фасада в confirmedFrontDepth расходится с исходной плоскостью')
  if (input.confirmedOverallDepth !== undefined && !input.depthToBody && !input.depthToFront) {
    if (input.frontDepth === undefined) throw new Error('Для confirmedOverallDepth нужна отдельная глубина до фасада или без ручек')
    if (Math.abs(input.size[2] - input.confirmedOverallDepth) > 0.01)
      throw new Error('Полная глубина в confirmedOverallDepth расходится с размером в size')
  }
  const {bands, desk, kind} = input
  const hasDrawers = band => band.columns.some(c => c.type === 'drawers')
  if (input.drawerBox) {
    if (desk?.perpendicular || (desk && desk.wing !== 'none')) throw new Error('Для настройки коробов нужен прямой стол с прямыми тумбами')
    if (!bands.some(hasDrawers)) throw new Error('В изделии нет ящиков для настройки коробов')
  }
  if (input.sectionAxes && kind !== 'case') throw new Error('Для осей секций нужен рецепт прямого комода или шкафа. Для стола оси пока недоступны.')
  if (kind === 'desk' && !desk) throw new Error('Задайте параметры стола в desk')
  if (kind === 'case' && desk) throw new Error('Поле desk применимо только к столу')
  if (desk?.perpendicular) {
    if (!['left', 'right'].includes(desk.pedestal) || desk.support === 'none') {
      throw new Error('Для desk.perpendicular задайте одну тумбу desk.pedestal и опору desk.support с другой стороны')
    }
    if (desk.wing !== 'none' || desk.wingWidth || desk.bevel || desk.outerBevel || input.top !== 'flush') {
      throw new Error('Для перпендикулярной тумбы нужна прямая столешница без скосов, top = flush и desk.wing = none')
    }
    if (input.frontDepth || input.depthToFront || input.depthToBody) {
      throw new Error('Укажите общий габарит в size и ширину перпендикулярной тумбы до фасада в desk.pedestalWidth')
    }
  } else if (desk?.topInset !== undefined) {
    throw new Error('desk.topInset применим только при desk.perpendicular = true')
  } else if (desk?.pedestalHeight !== undefined && (desk.pedestal === 'none' || desk.wing !== 'none')) {
    throw new Error('Для desk.pedestalHeight нужна тумба и прямая столешница без крыла')
  }
  if (desk?.pedestal === 'both' && desk.support !== 'none') {
    throw new Error('Для отдельной опоры (desk.support) нужна свободная сторона стола. При двух тумбах (desk.pedestal = both) укажите desk.support = none')
  }
  const copies = desk?.pedestal === 'none' ? 0 : desk?.pedestal === 'both' ? 2 : 1
  if (!copies && input.carcassThicknessMm !== undefined) throw new Error('Для толщины корпуса нужна тумба')
  if (copies && !bands.length) throw new Error('Опишите секции корпуса в bands')
  if (!copies && [input.sideOrnament, input.cornerOrnament, input.ornament].includes('diamond')) {
    throw new Error('Для орнамента требуется корпус')
  }
  if (!copies && bands.length) throw new Error('Укажите сторону тумбы для заданных секций bands')
  // Ограничиваем ширину развёртки до копирования. У каждой секции свой вес и свои настройки.
  for (const [i, band] of bands.entries()) {
    if (band.columns.reduce((sum, c) => sum + (c.across ?? 1), 0) > 100) {
      throw new Error('С учётом across в bands.' + i + '.columns допускается до 100 секций')
    }
    band.columns = band.columns.flatMap(({across = 1, ...column}) => Array.from({length: across}, () => ({...column})))
  }
  // Без рамок и ручек. Полный состав проверяем ещё раз после добавления отделки и опор.
  let parts = 4 * bands.length
  let moves = 0
  for (const {columns} of bands) for (const {type, count} of columns) {
    parts += 1
    if (type === 'drawers') parts += (input.drawerBox?.bottom === 'insetRear' ? 5 : 6) * (count ?? 1)
    else if (type === 'panel') parts++
    else if (type === 'open') parts += (count ?? 1) - 1
    else parts += (type === 'pair' ? 2 : 1) + (count ?? 0)
    if (type === 'drawers') moves += count ?? 1
    else if (type === 'pair') moves += 2
    else if (type === 'left' || type === 'right') moves++
  }
  if (moves * copies > 32) throw new Error('Для просмотра допускается до 32 движений')
  if (parts * copies > 512) throw new Error('Для просмотра допускается до 512 деталей')
  // Разрешаем наследование один раз, до расчёта глубины, зазоров и открывания.
  if (input.handleCount !== undefined && !bands.some(hasDrawers)) throw new Error('Для handleCount нужны ящики')
  for (const [i, band] of bands.entries()) {
    if (band.handleCount !== undefined && !hasDrawers(band)) throw new Error('Для bands.' + i + '.handleCount нужны ящики')
    for (const col of band.columns) {
      if (col.type === 'open') continue
      col.frame ??= band.frame ?? input.frame
      col.ornament ??= band.ornament ?? input.ornament
      if (col.type === 'panel') continue
      col.handle ??= band.handle ?? input.handle
      col.handleAt ??= band.handleAt ?? input.handleAt
      if (col.type !== 'drawers') continue
      col.handleCount ??= band.handleCount ?? input.handleCount
      if (col.handleCount === 2 && col.handle !== 'knob') throw new Error('Для handleCount = 2 выберите ручки-кнопки knob')
    }
  }
  return input
}
