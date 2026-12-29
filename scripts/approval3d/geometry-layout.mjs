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

// У полосы внешняя и обратная внутренняя дуги имеют общие радиальные сечения.
// Проверяем точки в координатах изделия, а не габарит прямоугольника призмы.
function arcBand(part, disk) {
  if (part.shape !== 'prism' || part.rotation?.some(Boolean)) return
  const {center: [cx, y, cz], outline} = part
  const n = outline.length / 2
  if (!Number.isInteger(n) || n < 3) return
  const points = outline.map(([x, z]) => [cx + x - disk.x, cz + z - disk.z])
  const inner = Math.hypot(...points.at(-1))
  const thickness = disk.radius - inner
  if (inner <= 0 || thickness <= tolerance || thickness >= Math.min(part.size[0], part.size[1])) return
  let start, end
  for (let i = 0; i < n; i++) {
    const [x, z] = points[i]
    const [u, v] = points.at(-1 - i)
    if (!near(Math.hypot(x, z), disk.radius)
        || Math.hypot(u - x * inner / disk.radius, v - z * inner / disk.radius) > tolerance) return
    let angle = Math.atan2(x, z)
    if (!i) start = angle
    else {
      if (angle < end) angle += 2 * Math.PI
      // Исключаем обратный обход и длинные хорды вместо плавной дуги.
      if (angle <= end || angle - end > Math.PI / 36) return
    }
    end = angle
  }
  return {part, start, end, thickness, y, top: y + part.size[1] / 2, bottom: y - part.size[1] / 2,
    left: cx - part.size[0] / 2, right: cx + part.size[0] / 2}
}

function radialColumn({parts, motions}) {
  const panels = parts.filter(p => p.id.endsWith('.face'))
  if (!panels.length || panels.length !== motions.length || panels.some(p => p.shape !== 'prism' || p.role)) return
  const deck = parts.find(p => p.id === 'deck')
  const cap = parts.find(p => p.id === 'cap')
  if (!deck || !cap) return
  const [x, , z] = deck.center
  const diameter = deck.size[0], radius = diameter / 2
  if (![deck, cap].every(p => p.shape === 'cylinder' && !p.motion && !p.role && !p.rotation?.some(Boolean)
      && near(p.size[0], diameter) && near(p.size[2], diameter) && near(p.center[0], x) && near(p.center[2], z))) return
  const bottom = deck.center[1] + deck.size[1] / 2, top = cap.center[1] - cap.size[1] / 2
  const byMotion = new Map(panels.map(p => [p.motion, p]))
  const faces = []
  for (const motion of motions) {
    const part = byMotion.get(motion.id)
    if (motion.kind !== 'slide' || motion.delta[0] || motion.delta[1] || motion.delta[2] <= 0
        || part?.id !== motion.id + '.face') return
    const face = arcBand(part, {x, z, radius})
    if (!face || face.start >= 0 || face.end >= Math.PI / 2 || !near(face.start * radius, -face.end * radius)
        || face.bottom < bottom - tolerance || face.top > top + tolerance || !near(part.center[0], x)
        || !near(part.center[2] + part.size[2] / 2, z + radius)) return
    if (faces.length && !near(faces[0].end * radius, face.end * radius)) return
    faces.push(face)
  }
  if (!orderedRows(faces)) return
  const walls = []
  for (const part of parts.filter(p => /^back\.\d+$/u.test(p.id))) {
    const wall = arcBand(part, {x, z, radius})
    if (!wall || part.motion || part.role || !near(wall.top, top) || !near(wall.bottom, bottom)) return
    if (wall.start < 0) {
      wall.start += 2 * Math.PI
      wall.end += 2 * Math.PI
    }
    walls.push(wall)
  }
  walls.sort((a, b) => a.start - b.start)
  if (!walls.length || walls.some((wall, i) => i && !near(walls[i - 1].end * radius, wall.start * radius))) return
  const gap = Math.min(...faces.map(f => f.thickness), ...walls.map(w => w.thickness)) / 2
  const seams = [walls[0].start - faces[0].end, 2 * Math.PI + faces[0].start - walls.at(-1).end]
  if (seams.some(angle => angle < -1e-10 || angle * radius > gap + tolerance)) return
  // Между соседними фасадами может остаться неподтверждённый проём.
  const covered = faces.every((face, i) => (i ? faces[i - 1].bottom : top) - face.top <= gap + tolerance)
    && faces.at(-1).bottom - bottom <= gap + tolerance
  return {faces, diameter, covered}
}

function radialHandles(parts, faces) {
  const handles = new Map()
  for (const part of parts) {
    if (part.role === 'handle') handles.set(part.id, part)
    else if (/\.handle(?:\.|$)/u.test(part.id)) return
  }
  let count = 0
  for (const {part: face} of faces) {
    const [x, y, z] = face.center
    let front = z + face.size[2] / 2
    const key = face.motion + '.handle'
    if (!handles.has(key)) continue
    for (const suffix of ['.base', '.stem', '']) {
      const piece = handles.get(key + suffix)
      if (!piece || piece.motion !== face.motion || piece.shape !== 'cylinder') return
      const [rx, ry, rz] = piece.rotation ?? []
      const [w, depth, d] = piece.size
      if (Math.abs(rx - Math.PI / 2) > 1e-10 || ry !== 0 || rz !== 0 || !near(w, d)
          || w > Math.min(face.size[0], face.size[1]) || !near(piece.center[0], x)
          || !near(piece.center[1], y) || !near(piece.center[2] - depth / 2, front)) return
      front = piece.center[2] + depth / 2
      handles.delete(piece.id)
    }
    count++
  }
  if (!handles.size) return count
}

// Для выбора фасада и для отчёта о разбивке действуют одни допуски и проверка хода.
// В произвольной сборке имя движения может отличаться от префикса детали.
export function frontRows(scene, parts) {
  if (parts.some(p => p.shape === 'prism')) {
    const column = radialColumn(scene)
    const selected = column?.faces.filter(f => parts.includes(f.part))
    if (selected?.length === parts.length) return selected.map(f => [f.part])
    return
  }
  const motions = new Map(scene.motions.map(m => [m.id, m]))
  const fronts = parts.map(part => {
    const rect = frontRectangle(motions.get(part.motion), part)
    return rect && {...rect, part}
  })
  if (new Set(fronts.map(f => f?.turn)).size !== 1) return
  return orderedRows(fronts)?.map(row => row.map(f => f.part))
}

// Для составного изделия проверяем короб за фасадом по деталям того же хода.
// У произвольной модели ключи стенок и префикс фасада могут различаться.
function drawerBottom(group, face) {
  const boards = group.filter(p => !p.role).map(rectangle).filter(r => r && r.turn === face.turn
    && r.front <= face.back + tolerance && r.left >= face.left - tolerance && r.right <= face.right + tolerance
    && r.bottom >= face.bottom - tolerance && r.top <= face.top + tolerance)
  return boards.find(r => {
    const depth = r.front - r.back
    if (depth <= face.front - face.back || face.back - r.front > face.front - face.back
        || r.left >= face.x || r.right <= face.x || r.top - r.bottom >= depth) return false
    const sides = boards.filter(s => s !== r && s.right - s.left < s.top - s.bottom
      && s.back <= r.z && s.front >= r.z && s.bottom <= r.top + tolerance && s.top > r.top)
    return sides.some(s => s.right < face.x) && sides.some(s => s.left > face.x)
  })
}

function worktop(parts) {
  const panels = parts.filter(p => !p.motion && !p.role
    && (/(?:^|[^\p{L}])столешница(?!\p{L})/iu.test(p.name) || (p.id === 'top' && p.material === 'top')))
  const top = panels.length === 1 && rectangle(panels[0])
  if (top && top.top - top.bottom < Math.min(top.right - top.left, top.front - top.back)) return top
}

function below(face, top) {
  return face.left >= top.left - tolerance && face.right <= top.right + tolerance
    && face.top <= top.bottom + tolerance && face.back <= top.front + tolerance && face.back > top.back
}

function underWorktop(top, row) {
  const rows = orderedRows(row)
  if (rows?.length !== 1) return false
  return rows[0].every((face, i, sorted) => {
    const gap = (face.front - face.back) / 2
    return below(face, top) && face.box.back >= top.back - tolerance && face.top >= top.bottom - gap
      && near(face.front, sorted[0].front) && (!i || face.left - sorted[i - 1].right <= gap)
  })
}

export function scopedDrawers(scene, scope) {
  const columnFaces = radialColumn(scene)?.faces
  if (columnFaces) return scope === 'pedestal' ? columnFaces.map(f => f.part) : []
  const groups = new Map(scene.motions.filter(m => m.kind === 'slide').map(m => [m.id, []]))
  for (const part of scene.parts) groups.get(part.motion)?.push(part)
  const faces = []
  for (const motion of scene.motions) {
    const group = groups.get(motion.id)
    if (!group) continue
    const parts = group.filter(p => !p.role && p.id.endsWith('.face'))
    const face = parts.length === 1 && frontRectangle(motion, parts[0])
    if (!face || (faces.length && faces[0].turn !== face.turn)) return []
    faces.push({...face, part: parts[0], box: drawerBottom(group, face)})
  }
  if (!faces.length) return []
  const top = worktop(scene.parts)
  // Одна тумба без соседних ящиков встречается и в ранних моделях без коробов.
  const aligned = (a, b) => near(a.left, b.left) && near(a.right, b.right) && near(a.front, b.front)
  if (faces.every(f => aligned(f, faces[0]))) {
    if (scope !== 'pedestal' || (top?.turn === faces[0].turn && !faces.every(f => below(f, top)))) return []
    return faces.map(f => f.part)
  }
  if (!top || top.turn !== faces[0].turn || faces.some(f => !f.box)) return []
  // Сначала берём весь ряд у столешницы. Крайний ящик может совпадать
  // по ширине и оси с отдельной колонкой под ним.
  const row = faces.filter(f => f.top <= top.bottom + tolerance && f.top >= top.bottom - (f.front - f.back) / 2)
  if (row.length < 2 || !underWorktop(top, row)) return []
  const column = faces.filter(f => !row.includes(f))
  if (column.length === 1 || !column.every(f => aligned(f, column[0])) || !orderedRows(column)) return []
  if (column.length && row.some(f => aligned(f, column[0]) && f.bottom - column[0].top <= (f.front - f.back) / 2)) return []
  // Колонка соседнего шкафа за краем столешницы не относится к тумбе стола.
  if (scope === 'pedestal' && !column.every(f => below(f, top))) return []
  return (scope === 'pedestal' ? column : row).map(f => f.part)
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
  const column = radialColumn(scene)
  if (column) {
    const handles = radialHandles(parts, column.faces)
    return {diameter: column.diameter, drawerRows: column.faces.map(() => 1), doorRows: [],
      ...(handles !== undefined && {handles}), ...(column.covered && {openCells: 0, openColumns: []})}
  }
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
