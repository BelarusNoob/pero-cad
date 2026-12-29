import { z } from 'zod'

const n = z.number().finite()
const text = z.string().trim().min(1)
const color = z.string().regex(/^#[0-9a-f]{6}$/i)
const source = z.enum(['assumed', 'calculated', 'confirmed'])
const diameter = n.min(300).max(1200)
const roundRecipe = z.object({
  kind: z.literal('round'), name: text, size: z.tuple([diameter, n.min(200).max(1800), diameter]),
  drawerCount: n.int().min(1).max(4), frontAngle: n.min(80).max(160).default(108),
  gap: n.min(1).max(6).default(2.5), rim: z.boolean().default(false),
  base: z.enum(['legs', 'plinth', 'none']).default('none'), baseHeight: n.nonnegative().max(450).optional(),
  tips: z.boolean().default(false), handle: z.enum(['knob', 'none']).default('none'),
  pullProjection: n.nonnegative().max(60).optional(),
  wood: z.boolean().default(false), bodyColor: color.default('#ded6c9'),
  frontColor: color.optional(), topColor: color.optional(), legColor: color.optional(),
  hardwareColor: color.default('#797876'),
  depthToBody: z.literal(true).default(true),
  confirmedBodyDepth: n.positive().optional(), confirmedFrontDepth: n.positive().optional(),
  confirmedOverallDepth: n.positive().optional(),
  dimensionSources: z.object({width: source, height: source, depth: source}).partial().strict().default({}),
  view: z.object({azimuth: n.min(-Math.PI).max(Math.PI), elevation: n.min(-Math.PI / 2).max(Math.PI / 2)})
    .strict().default({azimuth: 0.21, elevation: 0.24}),
  assumptions: z.array(text).default([]), questions: z.array(text).default([])
}).strict()

const deck = 18
const skin = 18
const capHeight = rim => rim ? 36 : 20

const guidance = {
  size: 'Укажите диаметр от 300 до 1200 мм и общую высоту от 200 до 1800 мм. Глубина без ручек равна диаметру.',
  drawerCount: 'В круглой тумбе можно разместить от 1 до 4 ящиков друг над другом.',
  frontAngle: 'Задайте угол проёма от 80 до 160 градусов.',
  gap: 'Укажите зазор между фасадами от 1 до 6 мм.',
  baseHeight: 'Высота опор от 20 до 450 мм. Для тумбы без опор укажите ноль.',
  pullProjection: 'Для кнопок нужен выступ от 16 до 60 мм. Без кнопок выступ равен нулю.'
}

export function isRoundCase(value) {
  return value?.kind === 'round'
}

export function normalizeRoundCase(value) {
  const result = roundRecipe.safeParse(value)
  if (!result.success) {
    const issue = result.error.issues[0]
    const key = issue.path[0]
    const field = (issue.keys ?? issue.path).join(', ')
    throw new Error(guidance[key] ?? ('Проверьте параметры круглой тумбы' + (field ? ' (' + field + ')' : '') + '.'))
  }
  const p = result.data
  const [d, h, depth] = p.size
  if (d !== depth || [p.confirmedBodyDepth, p.confirmedFrontDepth].some(v => v !== undefined && Math.abs(v - d) > 0.001))
    throw new Error('Для круга ширина и глубина до фасада без ручек должны совпадать с диаметром.')
  p.dimensionSources.depth ??= p.confirmedBodyDepth === undefined ? 'calculated' : 'confirmed'
  p.baseHeight ??= p.base === 'none' ? 0 : Math.round(Math.min(h * (p.base === 'legs' ? 0.18 : 0.1), 250))
  if ((p.base === 'none' ? p.baseHeight !== 0 : p.baseHeight < 20) || (p.tips && p.base !== 'legs'))
    throw new Error('Проверьте основание и высоту опор. Наконечники возможны только у ножек.')
  p.pullProjection ??= p.handle === 'none' ? 0 : 25
  if (p.handle === 'none' ? p.pullProjection !== 0 : p.pullProjection < 16)
    throw new Error(guidance.pullProjection)
  if (p.confirmedOverallDepth !== undefined && Math.abs(p.confirmedOverallDepth - d - p.pullProjection) > 0.001)
    throw new Error('Полная глубина должна совпадать с суммой диаметра и выступа кнопки.')
  const required = p.baseHeight + deck + capHeight(p.rim) + p.gap + (76 + p.gap) * p.drawerCount
  if (h < required) throw new Error('Для этих ящиков и опор нужна общая высота от ' + Math.ceil(required) + ' мм.')
  p.frontColor ??= p.bodyColor
  p.topColor ??= p.bodyColor
  p.legColor ??= p.bodyColor
  return p
}

// Ось Y направлена вверх. Углы от +Z к +X, начало в центре основания.
// Наружная и внутренняя дуги фасада, дно и обе боковины используют одни узлы.
// Включаем грани боковин явно, чтобы на стыках не появлялись щели или перехлёст.
function profile(p) {
  const r = p.size[0] / 2, inner = r - skin
  const half = p.frontAngle * Math.PI / 360
  const a = half - p.gap / (2 * r), wall = half + p.gap / (2 * r)
  // 10 мм под две части направляющей, 13 мм под стойку, запас в проёме 4 мм.
  const x = Math.min(inner * 0.66, inner * Math.sin(a) - 27)
  const side = Math.asin(x / inner), inside = Math.asin((x - 12) / inner)
  const limit = Math.sqrt(inner ** 2 - (x + 23) ** 2)
  const rear = -Math.floor(limit * 0.94), end = Math.floor(limit * 0.88)
  const travel = Math.floor((end - rear) * 0.85)
  // Бюджет на радиан с запасом на округление каждого участка и торцы.
  // Резервируем места и для обеих половин бортика, если он предусмотрен.
  const rimRate = 0.68
  const length = 2 * (2 * Math.PI - 2 * wall) + (p.rim ? 4 * Math.PI * rimRate : 0)
    + p.drawerCount * (4 * a + 2 * side + 2 * (side - inside))
  // На каждую из шести неподвижных полос до четырёх добавочных точек.
  // На ящик до 14 для фасада, 7 для дна и 8 для боковин. Потолок плотности
  // ограничивает один контур фасада даже при максимальном угле проёма.
  const rate = Math.min(78, Math.floor((2048 - 24 - 29 * p.drawerCount) / length))
  function angles(from, to, density = rate) {
    const count = Math.ceil((to - from) * density)
    return Array.from({length: count + 1}, (_, i) => i === count ? to : from + (to - from) * i / count)
  }
  const mirror = nodes => [...nodes.slice(1).reverse().map(v => -v), ...nodes]
  const sideAngles = angles(inside, side)
  const bottom = [...angles(0, inside), ...sideAngles.slice(1)]
  const face = mirror([...bottom, ...angles(side, a).slice(1)])
  return {r, inner, x, rear, end, travel, face, bottom: mirror(bottom), sideAngles, angles,
    wall, rimRate: rate * rimRate}
}

function arc(radius, nodes) {
  return nodes.map(angle => [radius * Math.sin(angle), radius * Math.cos(angle)])
}

function palette(p) {
  const panel = color => ({color, texture: p.wood ? 'wood' : 'plain'})
  return {
    body: panel(p.bodyColor), front: panel(p.frontColor), base: panel(p.legColor), top: panel(p.topColor),
    inside: panel('#d7c6ae'), handle: {color: p.hardwareColor, texture: 'metal', roughness: 0.32},
    guide: {color: '#a3a7af', texture: 'metal', roughness: 0.44}
  }
}

function builders(parts, r) {
  function add(id, name, material, center, size, options) {
    const [x, y, z] = center
    parts.push({id, name, material, center: [x + r, y, z + r], size, ...options})
  }
  function disk(id, name, material, lo, hi, radius, x = 0, z = 0) {
    add(id, name, material, [x, (lo + hi) / 2, z], [2 * radius, hi - lo, 2 * radius],
      {shape: 'cylinder', grain: id.startsWith('base.leg') ? 'y' : 'x'})
  }
  function prism(id, name, material, lo, hi, points, grain, motion) {
    const [[x, width], [z, depth]] = [0, 1].map(axis => {
      const values = points.map(pt => pt[axis]), min = Math.min(...values), max = Math.max(...values)
      return [(min + max) / 2, max - min]
    })
    add(id, name, material, [x, (lo + hi) / 2, z], [width, hi - lo, depth],
      {shape: 'prism', grain, outline: points.map(([u, v]) => [u - x, v - z]), ...(motion && {motion})})
  }
  function ring(id, name, material, lo, hi, nodes, outer, inner, motion) {
    const points = [...arc(outer, nodes), ...arc(inner, nodes).reverse()]
    prism(id, name, material, lo, hi, points, 'x', motion)
  }
  return {add, disk, prism, ring}
}

function shell(p, dimensions, tools, floor, ceiling) {
  const {r, inner, wall, angles, rimRate, x, rear, end} = dimensions
  const {disk, ring, add} = tools
  const h = p.size[1], b = p.baseHeight
  disk('deck', 'Круглое основание', 'body', b, floor, r)
  const stops = [wall, Math.PI / 2, Math.PI, 1.5 * Math.PI, 2 * Math.PI - wall]
  for (let i = 0; i < 4; i++) {
    ring('back.' + i, 'Радиусная стенка ' + (i + 1), 'body', floor, ceiling,
      angles(stops[i], stops[i + 1]), r, inner)
  }
  if (p.rim) {
    disk('cap', 'Нижний пояс крышки', 'top', ceiling, ceiling + 9, r)
    disk('cap.step', 'Уступ крышки', 'top', ceiling + 9, ceiling + 11, r - 4)
    disk('cap.upper', 'Верхний пояс крышки', 'top', ceiling + 11, ceiling + 21, r)
    disk('upper.surface', 'Круглая столешница', 'top', ceiling + 21, h - 7, r - 4)
    for (let i = 0; i < 2; i++) {
      ring('upper.rim.' + i, 'Бортик столешницы ' + (i + 1), 'top', h - 7, h,
        angles(i * Math.PI, (i + 1) * Math.PI, rimRate), r - 4, r - 15)
    }
  } else disk('cap', 'Круглая крышка', 'top', ceiling, h, r)
  if (p.base === 'plinth') disk('plinth', 'Круглый цоколь', 'body', 0, b, r * 0.88)
  if (p.base === 'legs') {
    const toe = p.tips ? Math.min(40, b / 4) : 0
    const radius = Math.max(8, Math.min(16, r / 30))
    const offset = (r - 3 * radius) / Math.SQRT2
    let index = 0
    for (const u of [-1, 1]) for (const v of [-1, 1]) {
      const id = 'base.leg' + ++index
      disk(id, 'Ножка №' + index, 'base', toe, b, radius, u * offset, v * offset)
      if (toe) disk(id + '.toe', 'Наконечник ножки №' + index, 'handle', 0, toe, radius * 0.88, u * offset, v * offset)
    }
  }
  for (const sign of [-1, 1]) {
    add('support.' + sign, 'Стойка направляющих', 'body',
      [sign * (x + 16.5), (floor + ceiling) / 2, (rear + end) / 2], [13, ceiling - floor, end - rear], {grain: 'y'})
  }
}

function handle(add, motion, y, r, length) {
  function cylinder(suffix, label, radius, lo, hi) {
    add(motion + '.handle' + suffix, label, 'handle',
      [0, y, r + (lo + hi) / 2], [radius * 2, hi - lo, radius * 2],
      {role: 'handle', shape: 'cylinder', rotation: [Math.PI / 2, 0, 0], motion})
  }
  cylinder('.base', 'Основание кнопки', 9, 0, 3)
  cylinder('.stem', 'Ножка кнопки', 5, 3, length - 7)
  cylinder('', 'Ручка-кнопка', 13, length - 7, length)
}

function drawer(p, dimensions, tools, index, motion, lo, hi) {
  const {r, inner, face, sideAngles, bottom, x, rear, end} = dimensions
  const {ring, add, prism} = tools
  const number = ' №' + index
  ring(motion + '.face', 'Радиусный фасад' + number, 'front', lo, hi, face, r, inner, motion)
  if (p.handle === 'knob') handle(add, motion, (lo + hi) / 2, r, p.pullProjection)
  const base = lo + 16, low = base + 8, high = hi - 22
  prism(motion + '.bottom', 'Дно ящика' + number, 'inside', base, low,
    [[-x, rear], ...arc(inner, bottom), [x, rear]], 'x', motion)
  add(motion + '.rear', 'Задняя стенка ящика' + number, 'inside',
    [0, (high + low) / 2, rear + 6], [2 * x, high - low, 12], {grain: 'x', motion})
  const side = [[x - 12, rear + 12], ...arc(inner, sideAngles), [x, rear + 12]]
  for (const sign of [-1, 1]) {
    const name = number + (sign < 0 ? ' слева' : ' справа')
    prism(motion + '.side.' + sign, 'Боковина ящика' + name, 'inside', low, high,
      side.map(([u, v]) => [sign * u, v]), 'z', motion)
    add(motion + '.rail.' + sign, 'Неподвижная направляющая' + name, 'guide',
      [sign * (x + 7.5), low + 10, (end + rear) / 2], [5, 20, end - rear], {grain: 'z'})
    add(motion + '.slide.' + sign, 'Подвижная направляющая' + name, 'guide',
      [sign * (x + 2.5), low + 10, (end + rear) / 2], [5, 14, end - rear], {grain: 'z', motion})
  }
}

export function roundCaseSpec(recipe) {
  const p = normalizeRoundCase(recipe)
  const {name, size, view, dimensionSources, questions, drawerCount, gap} = p
  const dimensions = profile(p)
  const parts = [], motions = []
  const tools = builders(parts, dimensions.r)
  const floor = p.baseHeight + deck, ceiling = size[1] - capHeight(p.rim)
  const pitch = (ceiling - floor - gap) / drawerCount
  shell(p, dimensions, tools, floor, ceiling)
  for (let i = 1; i <= drawerCount; i++) {
    const id = 'drawer.' + i
    motions.push({id, name: 'Ящик №' + i, kind: 'slide', delta: [0, 0, dimensions.travel]})
    drawer(p, dimensions, tools, i, id, ceiling - i * pitch, ceiling - (i - 1) * pitch - gap)
  }
  const assumptions = [
    ...p.assumptions,
    'Глубина без ручек равна диаметру. ' + (p.pullProjection
      ? 'Выступ кнопок ' + p.pullProjection + ' мм, полная глубина ' + (size[0] + p.pullProjection) + ' мм.'
      : 'Ручки не предусмотрены.'),
    'Для согласования приняты зазоры ' + gap + ' мм, толщина стенок ' + skin + ' мм, высота крышки ' + capHeight(p.rim) + ' мм'
      + (p.baseHeight ? ', высота опор ' + p.baseHeight + ' мм.' : '.'),
    'Отделка, профиль крышки, короба и фурнитура требуют согласования. Дуги переданы отрезками. '
      + 'Направляющие условные, ход ящиков ' + dimensions.travel + ' мм.'
  ]
  return {name, size, view, dimensionSources, assumptions, questions, parts, motions, materials: palette(p)}
}
