import { Box3, Euler, Matrix4, Vector3 } from 'three'

// Координаты в системе фасада. У боковых тумб локальная ширина направлена вдоль Z.
const tolerance = 0.1
const near = (a, b) => Math.max(a, b) <= Math.min(a, b) + tolerance
function local([x, y, z], turn) {
  return turn ? [-turn * z, y, turn * x] : [x, y, z]
}

function rectangle(part) {
  if (!part || (part.shape && part.shape !== 'box')) return
  const [rx, ry, rz] = part.rotation ?? [0, 0, 0]
  const turn = Math.round(ry / (Math.PI / 2))
  if (rx || rz || Math.abs(turn) > 1 || Math.abs(ry - turn * Math.PI / 2) > 1e-10) return
  const [x, y, z] = local(part.center, turn)
  const [w, h, d] = part.size
  return {turn, x, y, z, left: x - w / 2, right: x + w / 2, bottom: y - h / 2, top: y + h / 2,
    back: z - d / 2, front: z + d / 2}
}

function movingFront(motion, group) {
  const fronts = group.filter(p => p.id.endsWith('.face'))
  if (fronts.length !== 1 || fronts[0].role || fronts[0].id !== motion.id + '.face') return
  return frontRectangle(motion, fronts[0])
}

function frontRectangle(motion, part) {
  const face = rectangle(part)
  if (!face) return
  const [width, height, thickness] = part.size
  if (thickness >= Math.min(width, height)) return
  if (motion?.kind === 'slide') {
    const [x, y, z] = local(motion.delta, face.turn)
    if (x || y || z <= 0) return
  }
  return face
}

function orderedRows(fronts) {
  if (fronts.some(f => !f)) return
  fronts.sort((a, b) => b.y - a.y)
  const rows = []
  for (const face of fronts) {
    const row = rows.at(-1)
    if (!row || !near(row[0].y, face.y)) {
      rows.push([face])
    } else {
      row.push(face)
    }
  }
  let boundary = Infinity
  for (const row of rows) {
    if (row.some(f => f.top > boundary + 1e-10)) return
    boundary = Math.min(...row.map(f => f.bottom))
    // При вычислении нижней грани вычитание близких значений может
    // потерять точность. Учитываем только погрешность этих операций.
    const roundoff = Number.EPSILON * Math.max(...row.map(f => Math.abs(f.top)))
    for (const key of ['bottom', 'top']) {
      const edges = row.map(f => f[key])
      if (Math.max(...edges) > Math.min(...edges) + tolerance + roundoff) return
    }
    row.sort((a, b) => a.left - b.left)
    if (row.some((face, i) => i && face.left < row[i - 1].right - 1e-10)) return
  }
  return rows
}

// Для выбора фасада и для отчёта о разбивке действуют одни допуски и проверка хода.
// В произвольной сборке имя движения может отличаться от префикса детали.
export function frontRows(scene, parts) {
  const motions = new Map(scene.motions.map(m => [m.id, m]))
  const fronts = parts.map(part => {
    const rect = frontRectangle(motions.get(part.motion), part)
    return rect && {...rect, part}
  })
  if (new Set(fronts.map(f => f?.turn)).size !== 1) return
  return orderedRows(fronts)?.map(row => row.map(f => f.part))
}

function handleCount(parts, fronts) {
  const bodies = new Map()
  const fittings = []
  for (const part of parts) {
    if (part.role !== 'handle') {
      if (/\.handle(?:\.second)?(?:\.(?:stem|lip|post-?1))?$/u.test(part.id)) return
      continue
    }
    const face = fronts.get(part.motion)
    if (!face || !part.id.startsWith(part.motion + '.')) return
    const key = part.id.slice(part.motion.length + 1)
    const suffix = key === 'handle.stem.second' ? 'handle.second.stem' : key
    const match = /^(handle\.second|second\.handle|handle)(?:\.(stem|post-?1|lip))?$/u.exec(suffix)
    if (!match) return
    const id = part.motion + '.' + match[1]
    if (match[2]) {
      fittings.push({id, motion: part.motion})
      continue
    }
    const [x, y, z] = local(part.center, face.turn)
    if (x < face.left || x > face.right || y < face.bottom || y > face.top || z < face.front) return
    bodies.set(id, {motion: part.motion, x, y})
  }
  for (const [id, {motion, x, y}] of bodies) {
    if (id === motion + '.handle') continue
    const first = bodies.get(motion + '.handle')
    if (first?.motion !== motion || (near(first.x, x) && near(first.y, y))) return
  }
  if (fittings.some(({id, motion}) => bodies.get(id)?.motion !== motion)) return
  return bodies.size
}

// Проекция произвольной детали нужна только для исключения помех. Габарит
// сложной или наклонной детали может быть шире самой детали, поэтому при
// сомнении оставляем число проёмов неизвестным.
function projection(part, turn) {
  const rotation = new Matrix4().makeRotationFromEuler(new Euler(...(part.rotation ?? [0, 0, 0])))
  const half = new Vector3(...part.size).multiplyScalar(0.5)
  const {max} = new Box3(half.clone().negate(), half).applyMatrix4(rotation)
  const [x, y, z] = local(part.center, turn)
  const w = turn ? max.z : max.x
  const d = turn ? max.x : max.z
  return {left: x - w, right: x + w, bottom: y - max.y, top: y + max.y, back: z - d, front: z + d,
    panel: !part.motion && !part.role && rectangle(part)}
}

// Сверяем перекрытие чистого проёма с учётом зазоров. Стык шире половины
// толщины фасада считаем неоднозначным, если его не закрывает перемычка.
function openingCovered(covers, extras, opening) {
  const {left, right, bottom, top} = opening
  const gap = Math.min(...covers.map(f => (f.front - f.back) / 2))
  let y = bottom
  for (let i = 0; i < covers.length; i++) {
    const face = covers[i]
    if (face.bottom > y + gap && !extras.some(({panel}) => panel && panel.turn === face.turn
        && panel.left <= left && panel.right >= right && panel.bottom <= y + gap
        && panel.top >= face.bottom - gap && panel.front >= face.back && panel.back <= face.front)) return false
    if (face.paired) {
      const pair = covers[++i]
      if (!pair?.paired || pair.paired === face.paired || !near(face.bottom, pair.bottom) || !near(face.top, pair.top)) return false
      const [a, b] = face.paired === 'left' ? [face, pair] : [pair, face]
      if (a.left > left + gap || b.right < right - gap || b.left < a.right - 1e-10 || b.left > a.right + gap) return false
    } else if (face.left > left + gap || face.right < right - gap) return false
    y = face.top
  }
  return y >= top - gap
}

function sectionCells(section, left, right, base, top, side, extras) {
  const shelves = [], dividers = [], covers = []
  for (const {part, key, paired} of section) {
    const rect = rectangle(part)
    if (!rect || rect.turn !== side.turn) return
    if (key === 'face') {
      if (!near(rect.back, side.front + 2) || rect.left < left.left - tolerance || rect.right > right.right + tolerance) return
      covers.push({...rect, paired})
    } else {
      if (part.motion || !near(rect.left, left.right) || !near(rect.right, right.left)
          || !near(rect.back, side.back) || rect.front > side.front + 1e-10) return
      if (key === 'divider') {
        if (!near(rect.front, side.front)) return
        dividers.push(rect)
      } else shelves.push(rect)
    }
  }

  dividers.sort((a, b) => a.y - b.y)
  shelves.sort((a, b) => a.y - b.y)
  covers.sort((a, b) => a.bottom - b.bottom)
  const openings = []
  let shelf = 0, cover = 0, lower = base
  for (const upper of [...dividers, top]) {
    if (upper.bottom <= lower.top) return
    const first = shelf
    let free = lower.top
    while (shelf < shelves.length && shelves[shelf].y < upper.bottom) {
      const current = shelves[shelf++]
      if (current.bottom <= free || current.top >= upper.bottom) return
      free = current.top
    }
    // Между соседними ящиками нет горизонта. Их фасады вместе должны
    // закрывать весь проём. Полки внутри закрытого проёма не прибавляем.
    const start = cover
    while (cover < covers.length && covers[cover].bottom < upper.bottom) {
      const face = covers[cover++]
      if (face.bottom < lower.bottom - tolerance || face.top > upper.top + tolerance) return
    }
    if (cover > start) {
      if (!openingCovered(covers.slice(start, cover), extras,
        {left: left.right, right: right.left, bottom: lower.top, top: upper.bottom})) return
    } else {
      // Проверяем глубину корпуса и свободный доступ на ту же глубину перед ним.
      // Дальняя опора стола находится за пределами этого объёма.
      if (extras.some(p => p.front > side.back + 1e-10 && p.back < side.front + (side.front - side.back)
          && p.right > left.right + 1e-10 && p.left < right.left - 1e-10
          && p.top > lower.top + 1e-10 && p.bottom < upper.bottom - 1e-10)) return
      // Смежные открытые ряды одной секции образуют столбец. Если между
      // ними есть закрытый ряд, сохраняем два отдельных проёма.
      const last = openings.at(-1)
      const count = 1 + shelf - first
      if (last?.top === lower.bottom) {
        last.top = upper.bottom
        last.count += count
      } else {
        openings.push({left: left.right, right: right.left, bottom: lower.top, top: upper.bottom, count})
      }
    }
    lower = upper
  }
  if (shelf === shelves.length && cover === covers.length) return openings
}

function cabinetCells({walls, sections, dividers}, extras) {
  const {left, right, base, top, back} = walls
  if (!left || !right || !base || !top) return
  const sameDepth = r => near(r.back, left.back) && near(r.front, left.front)
  const sameHeight = r => near(r.bottom, left.bottom) && near(r.top, left.top)
  if (Object.values(walls).some(r => r.turn !== left.turn)
    || !sameHeight(right) || !sameDepth(right) || !near(base.bottom, left.bottom) || !near(top.top, left.top)
    || ![base, top].every(r => sameDepth(r) && near(r.left, left.right) && near(r.right, right.left))) return
  if (back && (!sameHeight(back) || !near(back.left, left.left) || !near(back.right, right.right)
    || !near(back.front, left.back))) return
  const sides = [left]
  for (const [index, wall] of dividers) {
    if (wall.turn !== left.turn || !sameDepth(wall) || !near(wall.bottom, base.top) || !near(wall.top, top.bottom)
      || index < 2 || index > dividers.size + 1) return
    sides[index - 1] = wall
  }
  sides.push(right)
  const openings = []
  for (let i = 1; i < sides.length; i++) {
    if (sides[i - 1].right >= sides[i].left) return
    const open = sectionCells(sections.get(i) ?? [], sides[i - 1], sides[i], base, top, left, extras)
    if (open === undefined) return
    openings.push(...open)
  }
  if ([...sections.keys()].every(i => i > 0 && i < sides.length)) return openings
}

function columnCounts(openings) {
  if (!openings.length) return []
  for (const key of ['bottom', 'top']) {
    const edges = openings.map(o => o[key])
    if (!near(Math.min(...edges), Math.max(...edges))) return
  }
  openings.sort((a, b) => a.left - b.left)
  if (openings.some((o, i) => i && o.left < openings[i - 1].right)) return
  return openings.map(o => o.count)
}

function openLayout(parts, fronts) {
  if ([...fronts.values()].some(face => !face)) return
  const cabinets = new Map()
  for (const part of parts) {
    if (!part.motion && part.id.endsWith('.base')) {
      cabinets.set(part.id.slice(0, -5), {walls: {}, sections: new Map(), dividers: new Map()})
    }
  }
  if (!cabinets.size) return
  const extras = []
  for (const part of parts) {
    const cell = /^(.+)\.s([1-9]\d*)\.r\d+\.(?:(left|right)\.)?(face|shelf\d+|divider)$/u.exec(part.id)
    if (cell) {
      const [, prefix, index, paired, key] = cell
      const shell = cabinets.get(prefix)
      if (!shell) return
      const n = Number(index)
      if (!shell.sections.has(n)) shell.sections.set(n, [])
      shell.sections.get(n).push({part, key, paired})
      continue
    }
    const wall = /^(.+)\.(left|right|base|back|top|s([1-9]\d*)\.divider)$/u.exec(part.id)
    const shell = wall && cabinets.get(wall[1])
    if (!shell) {
      extras.push(part)
      continue
    }
    const rect = rectangle(part)
    if (!rect || part.motion) return
    if (wall[3]) shell.dividers.set(Number(wall[3]), rect)
    else shell.walls[wall[2]] = rect
  }
  const openings = []
  let projections
  const outlines = []
  for (const shell of cabinets.values()) {
    const {left, right} = shell.walls
    if (!left || !right) return
    const turn = left.turn
    if (outlines.some(other => other.turn !== turn || (other.right > left.left + 1e-10
        && other.left < right.right - 1e-10 && other.top > left.bottom + 1e-10 && other.bottom < left.top - 1e-10))) return
    outlines.push({...left, right: right.right})
    projections ??= extras.map(p => projection(p, turn))
    const open = cabinetCells(shell, projections)
    if (open === undefined) return
    openings.push(...open)
  }
  return {openCells: openings.reduce((sum, o) => sum + o.count, 0), openColumns: columnCounts(openings)}
}

// Вызывается для уже проверенной сцены. Пропущенное свойство означает, что замер неоднозначен.
export function measureLayout(scene) {
  const {parts, motions} = scene
  const groups = new Map(motions.map(m => [m.id, []]))
  for (const part of parts) if (part.motion) groups.get(part.motion)?.push(part)
  const fronts = new Map(motions.map(m => [m.id, movingFront(m, groups.get(m.id))]))
  const turns = new Set([...fronts.values()].filter(Boolean).map(f => f.turn))
  const rows = kind => {
    const faces = motions.filter(m => m.kind === kind).map(m => fronts.get(m.id))
    if (!faces.length || turns.size <= 1) return orderedRows(faces)?.map(row => row.length)
  }
  const result = {drawerRows: rows('slide'), doorRows: rows('hinge'), handles: handleCount(parts, fronts),
    ...openLayout(parts, fronts)}
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined))
}
