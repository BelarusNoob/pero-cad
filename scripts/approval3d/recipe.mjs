import { compile } from './geometry.mjs'
import { parseRecipe } from './recipe-schema.mjs'
import { isRoundCase, roundCaseSpec } from './round-case.mjs'
import { splayed, splayedWidth, turnCabinet } from './recipe-return.mjs'
import { sectionLayouts, sectionWidths } from './section-axes-layout.mjs'

const relief = 6

function materials({colors = {}, wood = []}) {
  const body = colors.body ?? '#ded6c9'
  const palette = {body, front: body, top: body, inside: '#ece7de', base: body, handle: '#393838', ...colors}
  return Object.fromEntries(Object.entries(palette).map(([id, color]) => [
    id, {color, texture: wood.includes(id) ? 'wood' : id === 'handle' ? 'metal' : 'plain'}
  ]))
}

function add(spec, id, name, material, min, size, grain, props = {}) {
  const center = min.map((v, i) => v + size[i] / 2)
  spec.parts.push({id, name, material, center, size, grain, radius: Math.min(1, ...size.map(x => x / 2)), ...props})
}

function split(items, length) {
  const total = items.reduce((sum, item) => sum + item.weight, 0)
  return items.map(item => length * item.weight / total)
}

function cell({type, count}, drawerBox) {
  if (type === 'drawers') return {kind: 'drawer', count, drawerBox}
  if (type === 'open') return {kind: type, shelves: (count ?? 1) - 1}
  if (type === 'panel') return {kind: type}
  return {kind: 'door', hinge: type, shelves: count}
}

function frame(width, height, rail) {
  const trim = Math.min(54, width * 0.16, height * 0.18)
  rail('left', 0, 0, trim, height)
  rail('right', width - trim, 0, trim, height)
  rail('bottom', trim, 0, width - 2 * trim, trim)
  rail('top', trim, height - trim, width - 2 * trim, trim)
}

function frontStyle(col) {
  const active = !['panel', 'open'].includes(col.type)
  const handle = active ? col.handle ?? 'none' : 'none'
  const framed = col.type !== 'open' && col.frame
  const diamond = col.type !== 'open' && col.ornament === 'diamond'
  const raised = framed ? relief : diamond ? 3 : 0
  const reach = {none: 0, bar: 30, knob: 28, edge: 18, inset: 3}[handle]
  return {handle, framed, diamond, raised, reach, handleAt: col.handleAt ?? 'center', handleCount: col.handleCount}
}

function handleParts(spec, face, style, hinge) {
  const {handle, reach, handleAt, framed, raised} = style
  if (handle === 'none') return
  const [cx, cy, cz] = face.center
  const [w, h, d] = face.size
  const trim = Math.min(54, w * 0.16, h * 0.18)
  const vertical = hinge && handle === 'bar'
  const length = Math.min(180, (vertical ? h : w) * 0.44)
  const offset = vertical ? length / 2 + 20 : trim / 2
  const dx = hinge ? (handle === 'knob' || vertical ? trim / 2 : length / 2 + trim) : w / 2
  const x = cx + (hinge ? (hinge.angle < 0 ? 1 : -1) * (w / 2 - dx) : 0)
  const bottom = handleAt === 'bottom'
  let y = cy
  if (bottom) y = cy - h / 2 + offset
  else if (handleAt === 'top' || handle === 'edge') y = cy + h / 2 - offset
  const z = cz + d / 2 + (framed && (dx < trim || h / 2 - Math.abs(y - cy) < trim) ? relief : 0)
  const depth = cz + d / 2 + raised + reach - z
  function piece(key, name, ox, oy, dz, width, height, thick, props, parent = face.motion) {
    add(spec, parent + '.handle' + key, name, 'handle', [x + ox - width / 2, y + oy - height / 2, z + dz],
      [width, height, thick], vertical ? 'y' : 'x', {motion: face.motion, role: 'handle', ...props})
  }
  if (handle === 'bar') {
    for (const sign of [-1, 1]) {
      const shift = sign * (length / 2 - 9)
      piece('.post' + sign, 'Стойка ручки', vertical ? 0 : shift, vertical ? shift : 0, 0, 8, 8, depth - 10)
    }
    piece('', 'Ручка-скоба', 0, 0, depth - 10, vertical ? 10 : length, vertical ? length : 10, 10, {radius: 2})
  } else if (handle === 'knob') {
    const shifts = style.handleCount === 2 ? [-w / 4, w / 4] : [0]
    for (const [index, shift] of shifts.entries()) {
      const parent = index ? face.motion + '.second' : face.motion
      piece('.stem', 'Основание кнопки', shift, 0, 0, 9, 9, depth - 18, {}, parent)
      piece('', 'Ручка-кнопка', shift, 0, depth - 18, 24, 24, 18, {shape: 'sphere', radius: 0}, parent)
    }
  } else if (handle === 'edge') {
    piece('', 'Профильная ручка', 0, 0, 0, length, 4, depth - 3)
    piece('.lip', 'Кромка ручки', 0, bottom ? 4 : -4, depth - 3, length, 12, 3)
  } else {
    piece('', 'Накладка врезной ручки', 0, 0, 0, length, Math.min(22, trim - 1), depth, {radius: 1})
  }
}

function decorate(spec, face, col, motion) {
  const [cx, cy, cz] = face.center
  const [w, h, d] = face.size
  const z = cz + d / 2
  const group = face.motion ? {motion: face.motion} : {}
  const id = face.id.slice(0, -5)
  const style = frontStyle(col)
  const hinge = motion?.kind === 'hinge' && motion
  if (style.framed) {
    frame(w, h, (key, x, y, width, height) => {
      add(spec, id + '.frame.' + key, 'Рамка фасада', face.material,
        [cx - w / 2 + x, cy - h / 2 + y, z], [width, height, relief], height > width ? 'y' : 'x', group)
    })
  }
  handleParts(spec, face, style, hinge)
  if (style.diamond) {
    const shift = style.handle !== 'none' && style.handle !== 'edge' && style.handleAt === 'center' && (!hinge || style.handle === 'inset')
    const a = (shift ? 0.13 : 0.23) * Math.min(w, h)
    const center = cy - (shift ? h * 0.18 : 0)
    add(spec, id + '.diamond', 'Ромб на фасаде', face.material, [cx - a / 2, center - a / 2, z],
      [a, a, 3], 'x', {...group, rotation: [0, 0, Math.PI / 4]})
  }
}

function foot(spec, id, x, z, width, h, tapered) {
  if (!tapered) {
    add(spec, id, 'Ножка', 'base', [x, 0, z], [width, h, width], 'y', {radius: 2})
    return
  }
  // Вертикальная призма сужается к полу. После поворота локальная Z направлена вверх.
  const a = width / 2, b = h / 2
  spec.parts.push({
    id, name: 'Сужающаяся ножка', material: 'base', grain: 'z', shape: 'prism',
    center: [x + a, b, z + a], size: [width, width, h], rotation: [-Math.PI / 2, 0, 0],
    outline: [[-a / 2, -b], [a / 2, -b], [a, b], [-a, b]]
  })
}

function foundation(spec, input, id, x, w, d) {
  if (input.base === 'none') return 0
  const plinth = input.base === 'plinth'
  const h = input.baseHeight ?? (plinth ? 75 : 110)
  if (h < 4 || w < 100 || d < 110) throw new Error('Проверьте габариты опор')
  if (plinth) {
    const z = d - Math.min(60, d * 0.3) - 18
    add(spec, id + '.plinth', 'Цоколь', 'base', [x, 0, z], [w, h, 18], 'x')
    add(spec, id + '.rear', 'Задняя планка цоколя', 'base', [x, 0, 4], [w, h, 18], 'x')
    for (const [label, sx] of [['left', x], ['right', x + w - 18]]) {
      add(spec, id + '.' + label, 'Боковина цоколя', 'base', [sx, 0, 22], [18, h, z - 22], 'z')
    }
  } else {
    const width = Math.min(50, w * 0.23, d * 0.2)
    for (const [i, sx] of [x + 20, x + w - 20 - width].entries()) {
      for (const [j, sz] of [16, d - width - 32].entries()) {
        foot(spec, id + '.leg' + i + j, sx, sz, width, h, input.base === 'tapered')
      }
    }
  }
  return h
}

// При раскрытии дальняя внутренняя кромка описывает дугу радиуса hypot(ширина, толщина).
// Для двух встречных створок оставляем удвоенный запас на этот выход за край.
function clearance(columns, widths) {
  return Math.max(3, ...columns.map((col, j) => {
    if (!['left', 'right', 'pair'].includes(col.type)) return 0
    const width = widths[j] / (col.type === 'pair' ? 2 : 1)
    const thickness = 18 + frontStyle(col).raised
    if (width <= 2 * thickness) throw new Error('Проверьте ширину створки')
    return Math.ceil(thickness ** 2 / (width - thickness))
  }))
}

function hingeTravel(spec, motion, x, width, desk) {
  const [axis, , plane] = motion.pivot
  const rail = desk?.perpendicular && desk.rail
  if (axis < x + 12 && !(rail && desk.pedestal === 'right')) return
  if (axis > x + width - 12 && !(rail && desk.pedestal === 'left')) return
  // Ручка не должна уходить в проём соседнего ящика или задевать царгу за торцом тумбы.
  for (const part of spec.parts) {
    if (part.motion !== motion.id || part.role !== 'handle') continue
    const radius = Math.abs(part.center[0] - axis) - part.size[0] / 2
    const reach = part.center[2] + part.size[2] / 2 - plane
    if (radius <= 0) throw new Error('Проверьте ширину створки и ручки')
    const limit = Math.atan2(radius, reach)
    motion.angle = Math.sign(motion.angle) * Math.min(Math.abs(motion.angle), limit)
  }
}

function cabinet(spec, input, id, x, w, height, depth, members, rows) {
  const y = foundation(spec, input, id + '.base', x, w, depth)
  const h = height - y
  const {bands, sideFrame, carcassThicknessMm: thickness = 18} = input
  const post = input.cornerOrnament === 'diamond' ? Math.min(48, w * 0.08) : 0
  const badge = input.sideOrnament === 'diamond' ? 3 : 0
  const trim = sideFrame ? relief : 0
  const side = post + badge + trim
  const layouts = input.sectionAxes || rows ? sectionLayouts(input) : []
  const heights = split(bands, h)
  if (input.desk?.pedestalHeight !== undefined && heights.some(height => height <= 2 * thickness)) {
    throw new Error('В desk.pedestalHeight недостаточно места для корпуса и основания тумбы')
  }
  const cols = new Map()
  let bottom = y + h
  const cabinets = bands.map(({columns, colors, frontWood}, i) => {
    bottom -= heights[i]
    const layout = layouts[i]
    const widths = layout?.xMm ? sectionWidths(layout, x + side, x + w - side) : split(columns, w - 2 * side)
    if (layout?.xMm) {
      widths.forEach((width, j) => {
        const opening = width - (j === 0 ? thickness : thickness / 2) - (j === widths.length - 1 ? thickness : thickness / 2)
        // У прежнего короба зазоры 13 мм, стенки 12 мм и скругления 1 мм.
        // Для заданного короба проверяем фактический проём при построении ящика.
        if (opening <= 0 || (!input.drawerBox && layout.kind === 'drawers' && opening < 2 * (13 + 12) + 2)) {
          throw new Error('В секции ' + (j + 1) + ' слишком узкий проём. Уточните оси секций и толщину корпуса.')
        }
      })
    }
    const key = id + '.b' + (i + 1)
    const gap = clearance(columns, widths)
    if (rows && layout) rows.push({...layout, cabinetId: key, gap})
    let front = 'front'
    if (colors || frontWood !== undefined) {
      front = 'front.b' + (i + 1)
      const base = spec.materials.front
      spec.materials[front] = {color: colors?.front ?? base.color,
        texture: frontWood === undefined ? base.texture : frontWood ? 'wood' : 'plain'}
    }
    return {
      id: key, origin: [x + side, bottom, 0], size: [w - 2 * side, heights[i], depth],
      body: 'body', front, inside: 'inside', thickness, gap,
      sections: columns.map((col, j) => {
        cols.set(key + '.s' + (j + 1), col)
        return {width: widths[j], rows: [cell(col, input.drawerBox)]}
      })
    }
  })
  const scene = compile({name: spec.name, size: spec.size, materials: spec.materials, cabinets}, members)
  const roles = new Map(members.map(m => [m.partId, m.role]))
  for (const part of scene.parts) {
    // У тонкой плиты или узкого проёма скругление ограничено размером детали.
    const fitRadius = (input.carcassThicknessMm !== undefined && roles.has(part.id)) ||
      (input.drawerBox && part.motion && part.material === 'inside')
    const radius = fitRadius ? Math.min(1, Math.min(...part.size) / 2) : 1
    spec.parts.push({...part, radius})
    if (part.id.endsWith('.face')) decorate(spec, part, cols.get(part.id.replace(/\.r\d+\..*$/, '')), scene.motions.find(m => m.id === part.motion))
  }
  for (const motion of scene.motions) {
    if (motion.kind === 'hinge') {
      motion.pivot[2] += frontStyle(cols.get(motion.id.replace(/\.r\d+(\..*)?$/, ''))).raised
      hingeTravel(spec, motion, x + side, w - 2 * side, input.desk)
    }
    spec.motions.push(motion)
  }
  if (!side) return y
  const sideDepth = post ? depth - 7 : Math.min(...scene.parts.filter(p => roles.get(p.id) === 'left').map(p => p.size[2]))
  for (const label of ['left', 'right']) {
    const prefix = id + '.' + label
    const sx = (offset, thickness) => label === 'left' ? x + offset : x + w - offset - thickness
    if (post) {
      const px = sx(badge + trim, post)
      const a = Math.min(post * 0.5, h * 0.2)
      add(spec, prefix + '.post', 'Угловая стойка', 'body', [px, y, 4], [post, h, sideDepth], 'y')
      add(spec, prefix + '.post.diamond', 'Ромб на угловой стойке', 'body',
        [px + (post - a) / 2, y + h * 0.8 - a / 2, depth - 3], [a, a, 3], 'x', {rotation: [0, 0, Math.PI / 4]})
    }
    if (sideFrame) frame(sideDepth, h, (key, dz, dy, width, height) => {
      add(spec, prefix + '.frame.' + key, 'Рамка боковины', 'body',
        [sx(badge, trim), y + dy, 4 + dz], [trim, height, width], height > width ? 'y' : 'z')
    })
    if (badge) {
      const rail = Math.min(54, sideDepth * 0.16, h * 0.18)
      const a = rail * 0.5
      add(spec, prefix + '.side.diamond', 'Ромб на боковине', 'body',
        [sx(0, badge), y + h * 0.8 - a / 2, 4 + sideDepth - (rail + a) / 2], [badge, a, a], 'z',
        {rotation: [Math.PI / 4, 0, 0]})
    }
  }
  return y
}

const supportWidth = {none: 0, panel: 24, legs: 48, metal: 30, splayed: splayedWidth}

function support(spec, input, id, x, height, depth) {
  const {support} = input.desk
  if (support === 'none') return
  if (support === 'splayed') return splayed(spec, id, x, height, depth)
  if (support === 'panel') {
    add(spec, id, 'Опора из плиты', 'body', [x, 0, 20], [24, height, depth - 40], 'y')
    return
  }
  const metal = support === 'metal'
  const size = metal ? 30 : 48
  const gap = metal ? size : 0
  for (const [j, z] of [30, depth - 30 - size].entries()) {
    if (metal) {
      add(spec, id + '.post' + j, 'Стойка опоры', 'base', [x, gap, z], [size, height - 2 * gap, size], 'y')
    } else {
      foot(spec, id + '.leg' + j, x, z, size, height, input.base === 'tapered')
    }
  }
  if (metal) for (const [j, y] of [0, height - gap].entries()) {
    add(spec, id + '.bar' + j, 'Поперечина опоры', 'base', [x, y, 30], [size, gap, depth - 60], 'z')
  }
}

function worktop(spec, desk, y, thickness, oppositePedestal) {
  const [w, , d] = spec.size
  const {wing, topDepth = wing === 'none' ? d : d * 0.6, wingWidth = w * 0.35, bevel = 0, outerBevel = 0} = desk
  if (wing === 'none') {
    if (topDepth !== d || bevel || outerBevel) throw new Error('Проверьте глубину прямой столешницы и скос')
    add(spec, 'top', 'Столешница', 'top', [0, y, 0], [w, thickness, d], 'x', {radius: 2})
    return () => d
  }
  if (wingWidth <= outerBevel || wingWidth >= w || wingWidth + bevel > w - oppositePedestal
      || topDepth >= d || topDepth + bevel + outerBevel > d) {
    throw new Error('Проверьте ширину крыла, глубину столешницы и скос')
  }
  const corners = [[0, 0], [w, 0], [w, topDepth]]
  if (wingWidth + bevel < w) corners.push([wingWidth + bevel, topDepth])
  if (topDepth + bevel + outerBevel < d && bevel) corners.push([wingWidth, topDepth + bevel])
  if (outerBevel) corners.push([wingWidth, d - outerBevel])
  corners.push([wingWidth - outerBevel, d], [0, d])
  const sign = wing === 'left' ? 1 : -1
  const outline = corners.map(([x, z]) => [sign * (x - w / 2), z - d / 2])
  add(spec, 'top', 'Столешница', 'top', [0, y, 0], [w, thickness, d], 'x', {radius: 0, shape: 'prism', outline})
  return (side, span) => {
    if (wing !== side) return topDepth
    if (span > wingWidth) throw new Error('Опора шире крыла столешницы')
    return d - Math.max(0, span - wingWidth + outerBevel)
  }
}

function perpendicularDesk(spec, input, height, thickness, width, raised, members) {
  const {desk, size: [w, , d]} = input
  const {pedestal, pedestalHeight = height * 0.85, topDepth = d * 0.55, topInset = 0, rail} = desk
  const left = pedestal === 'left'
  const span = supportWidth[desk.support]
  const free = w - width - span
  if (topDepth < 160 || topDepth >= d) throw new Error('Проверьте desk.topDepth, нужна глубина от 160 мм и меньше общей')
  if (pedestalHeight >= height) throw new Error('Оставьте зазор над тумбой, уменьшите desk.pedestalHeight')
  if (free <= 0 || width < 110 || width - topInset < 60) {
    throw new Error('Проверьте desk.pedestalWidth и desk.topInset, нужно место для опоры и перекрытие тумбы от 60 мм')
  }
  // Торцевая планка оставляет полосу под царгу вне хода фасадов.
  const rear = rail ? 18 : 0
  const x = left ? 0 : w - width
  const unit = {...spec, parts: [], motions: []}
  const base = cabinet(unit, input, pedestal, 0, d - rear, pedestalHeight - 18, width - raised, members)
  turnCabinet(spec, unit, left, rear)
  if (rail) {
    add(spec, pedestal + '.end', 'Торцевая планка', 'body', [x, base, 0], [width, pedestalHeight - 18 - base, rear], 'y')
    const railHeight = Math.min(290, height * 0.4)
    add(spec, 'rail', 'Царга', 'body', [left ? width : span, height - railHeight, 0], [free, railHeight, rear], 'x')
  }
  add(spec, pedestal + '.lid', 'Крышка тумбы', 'body', [x, pedestalHeight - 18, 0], [width, 18, d], 'z')
  const overlap = width - topInset
  add(spec, pedestal + '.riser', 'Вставка под столешницей', 'body',
    [x + (left ? topInset : 0) + overlap * 0.18, pedestalHeight, topDepth * 0.1],
    [overlap * 0.64, height - pedestalHeight, topDepth * 0.8], 'z')
  add(spec, 'top', 'Столешница', 'top', [left ? topInset : 0, height, 0],
    [w - topInset, thickness, topDepth], 'x', {radius: 2})
  support(spec, input, left ? 'right' : 'left', left ? w - span : 0, height, topDepth)
  spec.view ??= {azimuth: left ? 0.7 : -0.7, elevation: 0.31}
}

function deskSpec(spec, input, total, raised, members) {
  const {desk, size: [w, h]} = input
  const {pedestal, support: type, rail} = desk
  const wall = pedestal === 'none' && type === 'none'
  // Без опор габарит самой консоли равен толщине плиты. Высоту от пола в толщину не переносим.
  if (wall && !rail && !desk.thickness && h > 60) {
    throw new Error('Укажите опоры стола или уточните толщину подвесной столешницы')
  }
  const thickness = desk.thickness ?? (wall && !rail ? h : 30)
  const height = h - thickness
  if (height < 0 || (wall && !rail && height !== 0)) throw new Error('Проверьте высоту и толщину столешницы')
  const width = desk.pedestalWidth ?? Math.min(440, w * 0.3)
  if (desk.perpendicular) return perpendicularDesk(spec, input, height, thickness, width, raised, members)
  const pedestalHeight = desk.pedestalHeight ?? height
  const gap = height - pedestalHeight
  if (gap !== 0 && gap < 4) throw new Error('Проверьте desk.pedestalHeight, для проставки нужен зазор от 4 мм')
  const lip = input.top === 'overhang' ? 18 : 0
  if (input.depthToFront) {
    if (desk.wing !== 'none') throw new Error('Для углового стола укажите общую глубину и замер до фасада раздельно')
    if (lip) {
      spec.size = [w, h, input.size[2] + lip]
      spec.dimensionSources = {...input.dimensionSources, depth: 'calculated'}
    }
  }
  const opposite = pedestal === 'both' || (pedestal !== 'none' && pedestal !== desk.wing)
  const depthAt = worktop(spec, desk, height, thickness, opposite ? width + lip : 0)
  const spans = []
  for (const side of ['left', 'right']) {
    const isCabinet = pedestal === 'both' || pedestal === side
    const span = isCabinet ? width : supportWidth[type]
    const x = side === 'left' ? lip : w - lip - span
    spans.push(span + lip)
    const depth = depthAt(side, span + lip)
    if (isCabinet) {
      const reach = input.depthToFront || input.depthToBody ? 0 : total - raised
      let front = depth - lip - reach
      if (input.frontDepth !== undefined) {
        front = input.frontDepth < depth ? input.frontDepth : depth - lip
        if (front + reach > spec.size[2] + 0.001) throw new Error('Проверьте глубину тумбы с ручками')
      }
      const lid = gap ? 18 : 0
      cabinet(spec, input, side, x, width, pedestalHeight - lid, front - raised, members)
      if (gap) {
        add(spec, side + '.cap', 'Крышка тумбы', 'body', [x, pedestalHeight - lid, 0], [width, lid, front], 'x')
        add(spec, side + '.spacer', 'Проставка под столешницей', 'base',
          [x + width * 0.18, pedestalHeight, front * 0.1], [width * 0.64, gap, front * 0.8], 'z')
      }
    } else support(spec, input, side, x, height, depth)
  }
  const free = w - spans[0] - spans[1]
  if (free <= 0) throw new Error('Проверьте ширину тумб и габарит стола')
  if (rail) {
    const railHeight = wall ? height : Math.min(height * 0.33, 210)
    add(spec, 'rail', 'Царга', 'body', [spans[0], height - railHeight, 42], [free, railHeight, 18], 'x')
  }
}

export function recipeSpec(value, carcass) {
  return buildRecipe(value, carcass)
}

// Привязки существуют только во время обмера. Сцена и файл рецепта их не содержат.
export function recipeSections(value) {
  const members = [], rows = []
  const spec = buildRecipe(value, members, rows)
  return {spec, members, rows}
}

function buildRecipe(value, carcass, rows) {
  if (isRoundCase(value)) return roundCaseSpec(value)
  const input = parseRecipe(value)
  const members = []
  const {name, size, dimensionSources, assumptions, questions, view, top} = input
  const spec = {name, size, dimensionSources, assumptions, questions, view, materials: materials(input), parts: [], motions: []}
  if (input.controlDimensions) spec.controlDimensions = input.controlDimensions
  const styles = input.bands.flatMap(b => b.columns.map(frontStyle))
  const raised = Math.max(0, ...styles.map(style => style.raised))
  const total = Math.max(0, ...styles.map(style => style.raised + style.reach))
  if (input.kind === 'desk') {
    deskSpec(spec, input, total, raised, members)
  } else {
    const [w, h, d] = size
    const lid = top === 'none' ? 0 : 24
    const lip = top === 'overhang' ? 14 : 0
    // В исходном задании D включает ручки. У compile размер корпуса задан без вылета ручек.
    const reach = input.depthToBody ? 0 : total - raised
    const front = input.frontDepth ?? (input.depthToFront ? d : d - Math.max(lip, reach))
    let cover = front + lip
    if (input.frontDepth !== undefined) {
      if (lip) cover = front + (d - front > reach ? d - front : Math.min(lip, d - front))
      if ((lip && cover <= front) || Math.abs(d - Math.max(cover, front + reach)) > 0.001) {
        throw new Error('Несовместимы общая глубина, замер до фасада и вылет ручек или крышки')
      }
    }
    if (Math.abs(cover - d) > 0.001) {
      spec.size = [w, h, cover]
      spec.dimensionSources = {...dimensionSources, depth: 'calculated'}
    }
    if (lid) add(spec, 'top', 'Крышка', 'top', [0, h - lid, 0], [w, lid, spec.size[2]], 'x')
    cabinet(spec, input, 'unit', lip, w - 2 * lip, h - lid, front - raised, members, rows)
  }
  const target = input.depthToFront ? size[2] : input.frontDepth
  if (target !== undefined) {
    const faces = spec.parts.filter(p => p.material === 'front' || p.material.startsWith('front.b'))
    const plane = Math.max(...faces.map(p => p.center[2] + p.size[2] / 2))
    if (Math.abs(plane - target) > 0.001) throw new Error('Проверьте глубину до фасада')
  }
  if (spec.parts.length > 512) throw new Error('Для просмотра допускается до 512 деталей')
  if (Array.isArray(carcass)) carcass.push(...members)
  return spec
}
