import { parseSpec, sceneErrors, maxParts } from './geometry-schema.mjs'
import { assertDrawerBoxPanels } from './drawer-box.mjs'
export { inspect, overallSize } from './geometry-inspect.mjs'

function split(items, field, total) {
  const flexible = items.filter(item => item[field] === undefined).length
  const rest = total - items.reduce((sum, item) => sum + (item[field] ?? 0), 0)
  if (flexible ? rest <= 0 : Math.abs(rest) > 0.001) throw new Error('Проверьте сумму размеров ' + field)
  return items.map(item => item[field] ?? rest / flexible)
}

// При вычитании двух координат проёма теряются младшие разряды.
// Учитываем только шум вычисления границ, не округляем саму деталь.
function exceedsOpening(length, low, high) {
  const noise = Math.min(1e-8, Number.EPSILON * 16 * Math.max(1, Math.abs(low), Math.abs(high)))
  return length - (high - low) > noise
}

function drawBox(ctx, cell, motion, faceBottom, faceHeight) {
  const {add, at, back, faceZ, inside} = ctx
  const {left, right, bottom, top, row} = cell
  const box = row.drawerBox
  const inset = box?.bottom === 'insetRear'
  const {gapMm: gap = 13, wallMm: t = 12, bottomMm: floor = 6, riseMm: rise = 0} = box ?? {}
  const x = left + gap
  const w = right - left - 2 * gap
  const inner = w - 2 * t
  const d = box?.depthMm ?? row.boxDepth ?? faceZ - back - 30
  const travel = box?.travelMm ?? row.travel ?? d * 0.8
  const z = faceZ - d

  // Для вкладного дна привязка учитывает и проём, и фактический фасад.
  // Это запас места на эскизе, без расчёта направляющих и присадки.
  const y = inset ? Math.max(bottom, faceBottom + 14.5) + 19 : bottom + 12 + floor
  const limit = inset ? Math.min(top, faceBottom + faceHeight - 14.5) - 1 : top
  const autoHeight = inset ? Math.min(180, limit - y) : Math.min(190, top - bottom - (24 + floor))
  const h = box?.heightMm ?? row.boxHeight ?? autoHeight
  if (box) {
    if (inner <= 0) throw new Error('В проёме не хватает ширины для стенок и боковых зазоров ящика ' + motion)
    if (exceedsOpening(d, back, faceZ)) throw new Error('Глубина короба превышает расстояние от фасада до задней стенки ' + motion)
    if (h <= 0 || exceedsOpening(h, y, limit) || (inset && h <= rise + floor)) {
      throw new Error('Не хватает высоты для стенок и дна ящика ' + motion)
    }
    const [l, base] = at([left, y, z])
    if (at([x, y, z])[0] <= l || at([x + w, y, z])[0] >= at([right, y, z])[0] ||
        (inset && at([x, y + rise, z])[1] <= base)) {
      throw new Error('Слишком мал зазор или подъём дна ящика ' + motion)
    }
  } else if (d > faceZ - back || bottom + 12 + h + 6 > top || (row.travel && row.travel > d)) {
    throw new Error('Проверьте размер и ход короба ' + motion)
  }
  const board = (key, name, min, size, grain) => {
    const part = add(motion + '.' + key, name, min, size, inside, grain, {motion})
    if (box && part.center.some((mid, i) => size[i] > 1e6 || mid - size[i] / 2 >= mid + size[i] / 2)) {
      throw new Error('Проверьте размеры детали короба ' + part.id)
    }
  }
  if (inset) board('bottom', 'Дно ящика', [x + t, y + rise, z + t], [inner, floor, d - t], 'x')
  else board('bottom', 'Дно ящика', [x, bottom + 12, z], [w, floor, d], 'x')
  board('left', 'Левая стенка ящика', [x, y, z], [t, h, d], 'z')
  board('right', 'Правая стенка ящика', [x + w - t, y, z], [t, h, d], 'z')
  board('back', 'Задняя стенка ящика', [x + t, y + rise, z], [inner, h - rise, t], 'x')
  if (!inset) board('front', 'Передняя стенка ящика', [x + t, y, faceZ - t], [inner, h, t], 'x')
  return travel
}

function handle(ctx, motion, config, hinge, x, y, w, h) {
  const {add, faceZ, ft} = ctx
  const {type, material = 'black', vertical = !!hinge, offsetX = 0, offsetY = 0} =
    typeof config === 'string' ? {type: config} : config
  if (type === 'none') return
  const length = config.width ?? Math.min(160, (vertical ? h : w) * 0.6)
  const inset = type === 'bar' && !vertical ? Math.min(w / 2, length / 2 + 32) : Math.min(42, w / 3)
  const cx = x + (hinge ? (hinge === 'left' ? w - inset : inset) : w / 2) + offsetX
  const cy = y + h / 2 + offsetY
  const hw = type === 'knob' ? 12 : (vertical ? 5 : length / 2)
  const hh = type === 'knob' ? 12 : (vertical ? length / 2 : 5)
  if (cx - hw < x || cx + hw > x + w || cy - hh < y || cy + hh > y + h || (type === 'bar' && length < 28)) {
    throw new Error('Проверьте положение и длину ручки ' + motion)
  }
  const z = faceZ + ft
  const prefix = motion + '.handle'
  const role = {motion, role: 'handle'}
  if (type === 'knob') {
    add(prefix + '.stem', 'Основание ручки', [cx - 5, cy - 5, z], [10, 10, 10], material, 'z', role)
    add(prefix, 'Ручка-кнопка', [cx - 12, cy - 12, z + 10], [24, 24, 19], material, 'y', {...role, shape: 'sphere'})
    return
  }
  for (const sign of [-1, 1]) {
    const shift = sign * (length / 2 - 10)
    add(prefix + '.post' + sign, 'Стойка ручки',
      [cx - 4 + (vertical ? 0 : shift), cy - 4 + (vertical ? shift : 0), z],
      [8, 8, 20], material, 'z', role)
  }
  const [dx, dy] = vertical ? [10, length] : [length, 10]
  add(prefix, 'Ручка-скоба', [cx - dx / 2, cy - dy / 2, z + 20],
    [dx, dy, 10], material, vertical ? 'y' : 'x', {...role, radius: 2})
}

function fill(ctx, cell) {
  const {add, scene, c, t, inside, depth, back, gap, faceZ, ft} = ctx
  const {id, row, x, y, w, h, left, right, bottom, top} = cell
  const n = row.shelves ?? 0
  const clear = (top - bottom - n * t) / (n + 1)
  if (right <= left || clear <= 0) throw new Error('Недостаточно места в проёме ' + id)
  for (let i = 1; i <= n; i++) {
    ctx.panel('shelf', 1, id + '.shelf' + i, 'Полка', [left, bottom + i * (clear + t) - t, back],
      [right - left, t, depth - (c.shelfInset ?? 20)], inside, 'x')
  }
  if (row.kind === 'open') return

  const hinges = row.hinge === 'pair' ? ['left', 'right'] : [row.hinge ?? 'left']
  const width = w / hinges.length - gap
  const height = h - gap
  const material = row.material ?? c.front ?? c.body ?? 'oak'
  const drawer = row.kind === 'drawer'
  const door = row.kind === 'door'
  const labelNumber = scene.motions.length + 1
  hinges.forEach((side, i) => {
    const motion = hinges.length === 2 ? id + '.' + side : id
    const fx = x + i * (width + gap) + gap / 2
    const fy = y + gap / 2
    let name = row.name ?? (drawer ? 'Ящик ' : 'Дверь ') + labelNumber
    if (row.name && row.count > 1) name += ' ' + cell.number
    if (drawer) {
      const travel = drawBox(ctx, cell, motion, fy, height)
      scene.motions.push({id: motion, name, kind: 'slide', delta: [0, 0, travel]})
    } else if (door) {
      const left = side === 'left'
      if (hinges.length === 2) name += left ? ' левая' : ' правая'
      const pivot = ctx.at([left ? fx : fx + width, y + h / 2, faceZ + ft])
      scene.motions.push({id: motion, name, kind: 'hinge', pivot, angle: (left ? -1 : 1) * (row.angle ?? Math.PI / 2)})
    }
    const label = drawer ? 'Фасад ящика' : door ? 'Створка' : 'Глухой фасад'
    const extra = door || drawer ? {motion} : {}
    if (row.radius) extra.radius = row.radius
    add(motion + '.face', label, [fx, fy, faceZ], [width, height, ft], material, row.grain ?? (door ? 'y' : 'x'), extra)
    if (door || drawer) handle(ctx, motion, row.handle ?? c.handle ?? 'none', door && side, fx, fy, width, height)
  })
}

function cabinet(scene, c, members) {
  const [w, h, d] = c.size ?? scene.size
  const {id, origin = [0, 0, 0], thickness: t = 18, back = 4, body = 'oak',
    inside = body, plinth = 0, frontThickness: ft = 18, gap = 3} = c
  const fronts = c.sections.some(section => section.rows.some(row => row.kind !== 'open'))
  const faceZ = d - ft
  const depth = (fronts ? faceZ - 2 : d) - back
  const at = min => min.map((v, i) => v + origin[i])
  const add = (key, name, min, size, material, grain, props = {}) => {
    if (scene.parts.length >= maxParts) throw new Error('В одной модели допускается до ' + maxParts + ' деталей')
    const center = at(min).map((v, i) => v + size[i] / 2)
    const part = {id: key, name, center, size, material, grain, ...props}
    scene.parts.push(part)
    return part
  }
  // Локальная ось толщины хранится отдельно от сцены и сохраняется при повороте тумбы.
  const panel = (role, axis, partId, ...args) => {
    const part = add(partId, ...args)
    const mid = part.center[axis]
    // Если две грани слились при вычислении координат, показать толщину невозможно.
    if (part.size[axis] !== t || mid - t / 2 >= mid + t / 2) throw new Error('Проверьте толщину корпуса у ' + partId)
    members?.push({cabinetId: id, partId, role, axis})
  }
  const ctx = {at, add, panel, scene, c, t, inside, depth, back, gap, faceZ, ft}
  const wallH = h - plinth

  if (plinth) {
    const z = back + depth - (c.plinthInset ?? 50) - t
    const material = c.plinthMaterial ?? body
    const side = [t, plinth, z - back - t]
    add(id + '.plinth', 'Цоколь', [0, 0, z], [w, plinth, t], material, 'x')
    add(id + '.plinth.back', 'Задняя планка цоколя', [0, 0, back], [w, plinth, t], material, 'x')
    add(id + '.plinth.left', 'Левая планка цоколя', [0, 0, back + t], side, material, 'z')
    add(id + '.plinth.right', 'Правая планка цоколя', [w - t, 0, back + t], [...side], material, 'z')
  }
  if (back) add(id + '.back', 'Задняя стенка', [0, plinth, 0], [w, wallH, back], inside, 'y')
  panel('left', 0, id + '.left', 'Левая боковина', [0, plinth, back], [t, wallH, depth], body, 'y')
  panel('right', 0, id + '.right', 'Правая боковина', [w - t, plinth, back], [t, wallH, depth], body, 'y')
  panel('base', 1, id + '.base', 'Дно корпуса', [t, plinth, back], [w - 2 * t, t, depth], body, 'x')
  panel('top', 1, id + '.top', 'Крышка', [t, h - t, back], [w - 2 * t, t, depth], body, 'x')

  // Номинальные размеры идут до осей разделителей. Чистый проём учитывает толщину плит.
  const widths = split(c.sections, 'width', w)
  let drawerBox
  let x = 0
  c.sections.forEach((section, i) => {
    const sid = id + '.s' + (i + 1)
    const width = widths[i]
    const left = x + (i === 0 ? t : t / 2)
    const right = x + width - (i === widths.length - 1 ? t : t / 2)
    if (i) panel('divider', 0, sid + '.divider', 'Перегородка',
      [x - t / 2, plinth + t, back], [t, wallH - 2 * t, depth], inside, 'y')
    const rows = section.rows.flatMap(row => Array(row.count ?? 1).fill(row))
    const heights = split(rows, 'height', wallH)
    const divider = j => rows[j].kind !== 'drawer' || rows[j + 1].kind !== 'drawer'
    let y = plinth
    rows.forEach((row, j) => {
      drawerBox ??= row.drawerBox
      const rid = sid + '.r' + (j + 1)
      const bottom = y + (j === 0 ? t : divider(j - 1) ? t / 2 : 0)
      const top = y + heights[j] - (j === rows.length - 1 ? t : divider(j) ? t / 2 : 0)
      if (j && divider(j - 1)) panel('horizontal', 1, rid + '.divider', 'Горизонт',
        [left, y - t / 2, back], [right - left, t, depth], inside, 'x')
      fill(ctx, {id: rid, number: j + 1, row, x, y, w: width, h: heights[j], left, right, bottom, top})
      y += heights[j]
    })
    x += width
  })
  return drawerBox
}

const palette = {
  oak: {color: '#c59b6d', texture: 'wood'},
  walnut: {color: '#805237', texture: 'wood'},
  white: {color: '#f4f1ea', texture: 'plain'},
  black: {color: '#2c2d30', texture: 'plain'},
  steel: {color: '#b5bcc1', texture: 'metal', roughness: 0.32},
  glass: {color: '#bbd7da', texture: 'glass', roughness: 0.1},
  stone: {color: '#d8d2c8', texture: 'stone'}
}

export function compile(input, carcass) {
  const spec = parseSpec(input)
  const members = Array.isArray(carcass) ? [] : undefined
  const {name, size, assumptions = [], questions = [], motions = [], materials, overrides = {}} = spec
  const dimensionSources = {width: 'assumed', height: 'assumed', depth: 'assumed', ...spec.dimensionSources}
  const scene = {name, size, dimensionSources, assumptions, questions, parts: [], motions: [...motions], materials: {...palette, ...materials}}
  if (spec.view) scene.view = spec.view
  if (spec.controlDimensions) scene.controlDimensions = spec.controlDimensions
  let drawerBox
  for (const c of spec.cabinets ?? []) drawerBox = cabinet(scene, c, members) ?? drawerBox
  for (const {min, ...part} of spec.parts ?? []) {
    if (min) part.center = min.map((v, i) => v + part.size[i] / 2)
    scene.parts.push(part)
  }
  for (const part of scene.parts) {
    if (Object.hasOwn(overrides, part.id)) Object.assign(part, overrides[part.id])
  }
  const ids = new Set(scene.parts.map(p => p.id))
  for (const key of Object.keys(overrides)) if (!ids.has(key)) throw new Error('Не найдена деталь ' + key)
  const errors = sceneErrors(scene)
  if (errors.length) throw new Error(errors.join('\n'))
  if (drawerBox) assertDrawerBoxPanels(scene, drawerBox)
  if (members) carcass.push(...members)
  return structuredClone(scene)
}
