import { compile } from './geometry.mjs'
import { frontRows } from './geometry-layout.mjs'
import { assertControlDimensionsPreserved, measureControlDimensions, measurementParts, outside } from './geometry-controls.mjs'
import { recipeSections } from './recipe.mjs'
import { positions, samePositions, sectionAxesSchema } from './section-axes-layout.mjs'

export { mergeSectionAxes, sectionAxesSchema } from './section-axes-layout.mjs'

function requireMatch(ok) {
  if (!ok) throw new Error('Проверьте оси секций. Детали или движения расходятся с рецептом.')
}

function match(actual, expected, ...coordinates) {
  requireMatch(Number.isFinite(actual) && Number.isFinite(expected) && !outside(actual, expected, ...coordinates))
}

// Образец пересобран из рецепта. Перекраска может менять отделку, но не геометрию или привязки.
function checkStructure(expected, scene) {
  const parts = new Map(scene.parts.map(p => [p.id, p]))
  const motions = new Map(scene.motions.map(m => [m.id, m]))
  requireMatch(samePositions(expected.size, scene.size) && parts.size === expected.parts.length && motions.size === expected.motions.length)
  for (const p of expected.parts) {
    const current = parts.get(p.id)
    requireMatch(current && p.motion === current.motion && p.role === current.role && p.shape === current.shape &&
      samePositions(p.size, current.size) && samePositions(p.center, current.center) &&
      samePositions(p.rotation ?? [], current.rotation ?? []) && JSON.stringify(p.outline) === JSON.stringify(current.outline))
  }
  for (const m of expected.motions) {
    const current = motions.get(m.id)
    requireMatch(current && m.kind === current.kind && (m.kind === 'slide'
      ? samePositions(m.delta, current.delta)
      : m.angle === current.angle && samePositions(m.pivot, current.pivot)))
  }
  assertControlDimensionsPreserved(expected, scene)
  assertControlDimensionsPreserved(scene, expected)
}

function faceSeams(faces, gap, left, right, minX) {
  match(faces[0].min[0] - left, gap / 2, left)
  match(right - faces.at(-1).max[0], gap / 2, right)
  return faces.slice(1).map((b, i) => {
    const a = faces[i]
    for (const axis of [1, 2]) {
      requireMatch(Math.max(a.min[axis], b.min[axis]) < Math.min(a.max[axis], b.max[axis]))
      match(a.min[axis], b.min[axis])
      match(a.max[axis], b.max[axis])
    }
    const start = a.max[0], end = b.min[0]
    match(end - start, gap, start, end)
    return (start + end) / 2 - minX
  })
}

function checkIntervals(layout, actual, leftMm, rightMm, walls) {
  const {xMm, pairSeams, seamCount} = layout
  requireMatch(actual.length === seamCount)
  const points = [leftMm, ...actual, rightMm]
  const target = xMm && [leftMm, ...xMm, rightMm]
  let divider = 0
  let lastWall = leftMm, lastTarget = leftMm
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1], end = points[i]
    requireMatch(end > start)
    if (target) {
      match(end, target[i])
      match(end - start, target[i] - target[i - 1], start, end)
    }
    if (pairSeams.includes(i)) {
      match(end, (start + points[i + 1]) / 2)
    } else {
      // Перегородки образуют собственную цепочку, пропускающую внутренние швы пар.
      const wall = i > seamCount ? rightMm : walls[divider++]
      match(end, wall)
      if (target) {
        match(wall, target[i])
        match(wall - lastWall, target[i] - lastTarget, lastWall, wall)
        lastTarget = target[i]
      }
      lastWall = wall
    }
  }
  requireMatch(divider === walls.length)
}

function measureRows(layout, confirmed, expected, members, parts, minX) {
  const {kind, cabinetId, linkedRows, pairSeams, gap} = layout
  const requested = positions(layout, confirmed)
  if (requested && (!layout.xMm || !samePositions(requested, layout.xMm))) {
    throw new Error('Подтверждённые оси секций расходятся с заданием в рецепте.')
  }
  const box = id => {
    const part = parts.get(id)
    requireMatch(part?.supported)
    return part.box
  }
  const panels = role => members.filter(m => m.cabinetId === cabinetId && m.role === role).map(m => box(m.partId))
  const left = panels('left')[0].min[0], right = panels('right')[0].max[0]
  const leftMm = left - minX, rightMm = right - minX
  const walls = panels('divider').map(b => (b.min[0] + b.max[0]) / 2 - minX)
  // Привязка каждой створки идёт от движения проверенной сборки. Номер r1 в компиляторе
  // считается снизу. Для замера сортируем ряды по высоте и фасады по ширине образца.
  const fronts = expected.parts.filter(p => p.motion?.startsWith(cabinetId + '.') && p.id === p.motion + '.face')
  const rows = kind === 'open' ? [[]] : frontRows(expected, fronts)
  requireMatch(rows?.length === linkedRows.length)
  return linkedRows.map((row, i) => {
    const xMm = kind === 'open' ? walls : faceSeams(rows[i].map(p => box(p.id)), gap, left, right, minX)
    checkIntervals(layout, xMm, leftMm, rightMm, walls)
    return {kind, row, xMm, leftMm, rightMm, linkedRows, pairSeams, status: requested ? 'confirmed' : 'proposed'}
  })
}

export function checkSectionAxes(recipe, scene, confirmed, bounds) {
  const required = confirmed !== undefined || recipe?.sectionAxes !== undefined
  try {
    if (recipe?.kind !== 'case') throw new Error('Для осей секций нужен рецепт прямого комода или шкафа.')
    const {spec, members, rows} = recipeSections(recipe)
    if (!rows.length && !required) return []
    const requests = confirmed === undefined ? undefined : sectionAxesSchema.parse(confirmed)
    const expected = compile(spec)
    // Карта из B3D должна содержать каждую деталь, включая декор, полки и короба.
    const {parts, mismatch} = measurementParts(scene, bounds)
    if (mismatch) throw new Error('Границы деталей B3D расходятся с моделью при проверке осей секций.')
    checkStructure(expected, scene)
    measureControlDimensions(scene, bounds)
    const boxes = [...parts.values()].map(p => p.box)
    const minX = Math.min(...boxes.map(b => b.min[0]))
    const maxX = Math.max(...boxes.map(b => b.max[0]))
    match(minX, 0)
    match(maxX, expected.size[0])
    match(maxX - minX, expected.size[0])
    const reports = rows.flatMap(layout => measureRows(layout, requests, expected, members, parts, minX))
    if (requests && reports.filter(r => r.status === 'confirmed').length !== requests.length) {
      throw new Error('Проверьте оси секций. Не все подтверждённые ряды найдены в рецепте.')
    }
    return reports
  } catch (error) {
    if (required) throw error
    return []
  }
}
