import { Box3, Euler, Matrix4 } from 'three'
import { prismBounds } from './geometry-contour.mjs'
import { controlDimensionsSchema, sceneErrors } from './geometry-schema.mjs'

export { controlDimensionsSchema }

const axes = [0, 1, 2]
const tolerance = 0.001

// При вычитании шум зависит от величины исходных координат. Ограничиваем
// поправку даже для удалённых деталей, сами измерения оставляем без округления.
const roundoff = (...values) => Math.min(1e-8, Number.EPSILON * 16 * Math.max(1, ...values.map(Math.abs)))
export const outside = (actual, mm, ...coordinates) => Math.abs(actual - mm) > tolerance + roundoff(actual, mm, ...coordinates)

const validPoint = p => Array.isArray(p) && p.length === 3 && axes.every(i => Number.isFinite(p[i]))
const validBox = b => validPoint(b?.min) && validPoint(b.max) && axes.every(i => b.min[i] < b.max[i])

function definitions(model) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) throw new Error('Проверьте модель для замеров')
  if (model.controlDimensions === undefined) return []
  const result = controlDimensionsSchema.safeParse(model.controlDimensions)
  if (!result.success) throw new Error('Проверьте определения контрольных размеров')
  return result.data
}

export function assertControlDimensionsPreserved(before, after) {
  const next = new Map(definitions(after).map(d => [d.id, d]))
  for (const previous of definitions(before)) {
    if (JSON.stringify(previous) !== JSON.stringify(next.get(previous.id))) {
      throw new Error('Сохраните контрольный размер «' + previous.label + '» ' + previous.mm + ' мм и его привязки без изменений')
    }
  }
}

function quarterTurns({rotation}) {
  if (!rotation) return [0, 0, 0]
  const quarter = Math.PI / 2
  const turns = rotation.map(angle => Math.round(angle / quarter))
  if (turns.every((n, i) => Number.isSafeInteger(n) && n * quarter === rotation[i])) return turns
}

function alignedSize(part, turns) {
  // Точная перестановка длин в порядке поворотов Euler XYZ без погрешности синусов и косинусов.
  const size = [...part.size]
  for (const i of [2, 1, 0]) {
    if (turns[i] % 2) {
      const a = (i + 1) % 3, b = (i + 2) % 3
      const saved = size[a]
      size[a] = size[b]
      size[b] = saved
    }
  }
  return size
}

// Наклонные детали могут перекрыть стык. У тел вращения и скруглённых
// контуров B3D крайние точки отличаются от углов повёрнутого параллелепипеда.
function projectedSize(part, readback) {
  const {size, shape, radius} = part
  const matrix = new Matrix4().makeRotationFromEuler(new Euler(...part.rotation))
  const grain = part.grain ? 'xyz'.indexOf(part.grain) : size.indexOf(Math.max(...size))
  const shortest = Math.min(...size)
  const normal = part.role === 'handle' ? 2 : axes.find(i => i !== grain && size[i] === shortest) ?? grain
  return axes.map(i => {
    const weights = axes.map(j => Math.abs(matrix.elements[j * 4 + i]))
    const [x, y, z] = size.map((v, j) => v * weights[j])
    if (shape === 'cylinder') return Math.hypot(x, z) + y
    if (shape === 'sphere') return Math.hypot(x, y, z)
    if (!readback || !radius) return x + y + z
    const [a, b] = weights.filter((_, j) => j !== normal)
    return x + y + z - 2 * radius * (a + b - Math.hypot(a, b))
  })
}

function bounds(part, readback, turns) {
  if (part.shape === 'prism') {
    const matrix = new Matrix4().makeRotationFromEuler(new Euler(...(part.rotation ?? [0, 0, 0]))).setPosition(...part.center)
    const box = new Box3()
    prismBounds(part, matrix, box)
    return {min: box.min.toArray(), max: box.max.toArray()}
  }
  const size = turns ? alignedSize(part, turns) : projectedSize(part, readback)
  const min = part.center.map((v, i) => v - size[i] / 2)
  const max = part.center.map((v, i) => v + size[i] / 2)
  return {min, max}
}

function point(anchor, axis, parts) {
  function lookup(id) {
    const entry = parts.get(id)
    if (!entry) throw new Error('Не найдена деталь ' + id)
    if (!entry.supported) throw new Error('Для замера нужна прямоугольная деталь с гранями по осям модели. Проверьте ' + id)
    return entry.box
  }
  if (!anchor.seam) {
    const box = lookup(anchor.part)
    return axes.map(i => i === axis ? box[anchor.edge][i] : box.min[i] / 2 + box.max[i] / 2)
  }
  const [first, second] = anchor.seam
  const a = lookup(first), b = lookup(second)
  const min = axes.map(i => i === axis ? a.max[i] : Math.max(a.min[i], b.min[i]))
  const max = axes.map(i => i === axis ? b.min[i] : Math.min(a.max[i], b.max[i]))
  // Отделяем шум преобразования координат B3D от допуска самого замера.
  const noise = roundoff(...min, ...max)
  const gap = max[axis] - min[axis]
  if (gap < -noise || gap > 10 + noise || axes.some(i => i !== axis && max[i] - min[i] <= noise)) {
    throw new Error('Проверьте стык ' + first + ' и ' + second + '. Нужны встречные грани с зазором от 0 до 10 мм')
  }
  for (const [id, {box}] of parts) {
    if (id === first || id === second) continue
    if (axes.every(i => box.min[i] < max[i] - noise && box.max[i] > min[i] + noise)) {
      throw new Error('Другая деталь может перекрывать шов ' + first + ' и ' + second)
    }
  }
  return axes.map(i => min[i] / 2 + max[i] / 2)
}

function checkChains(measured) {
  // Все отрезки направлены к большим координатам. Для каждого конца достаточно
  // сохранить два пути с крайними отклонениями, даже если цепочка ветвится.
  const paths = new Map()
  const coordinate = d => d.start['xyz'.indexOf(d.axis)]
  for (const d of [...measured].sort((a, b) => coordinate(a) - coordinate(b))) {
    const from = JSON.stringify([d.axis, d.from])
    const to = JSON.stringify([d.axis, d.to])
    const candidates = [...(paths.get(to) ?? []), {label: d.label, start: coordinate(d), mm: d.mm, delta: d.deltaMm}]
    for (const previous of paths.get(from) ?? []) {
      const mm = previous.mm + d.mm
      const end = d.end['xyz'.indexOf(d.axis)]
      const actual = end - previous.start
      if (outside(actual, mm, previous.start, end)) {
        throw new Error('Цепочка от «' + previous.label + '» до «' + d.label + '». Задано ' + mm + ' мм, получилось ' + actual + ' мм')
      }
      candidates.push({...previous, mm, delta: actual - mm})
    }
    candidates.sort((a, b) => a.delta - b.delta)
    paths.set(to, candidates.length > 2 ? [candidates[0], candidates.at(-1)] : candidates)
  }
}

function readBounds(boundsById, count) {
  const data = new Map()
  if (boundsById?.size !== count || typeof boundsById[Symbol.iterator] !== 'function') {
    throw new Error('Проверьте состав деталей при сверке границ B3D')
  }
  for (const entry of boundsById) {
    if (!Array.isArray(entry) || entry.length !== 2 || data.has(entry[0]) || data.size >= count) {
      throw new Error('Проверьте ключи деталей при сверке границ B3D')
    }
    data.set(entry[0], entry[1])
  }
  return data
}

export function measurementParts(scene, boundsById) {
  if (sceneErrors(scene).length) throw new Error('Проверьте детали для контрольных размеров')
  const readback = boundsById === undefined ? undefined : readBounds(boundsById, scene.parts.length)
  const parts = new Map()
  let mismatch = false
  for (const part of scene.parts) {
    if (part.id.trim() !== part.id) throw new Error('Проверьте идентификаторы деталей для контрольных размеров')
    const turns = quarterTurns(part)
    const expected = bounds(part, readback !== undefined, turns)
    const box = readback ? readback.get(part.id) : expected
    if (!validBox(expected) || !validBox(box)) throw new Error('Проверьте границы деталей для контрольных размеров')
    if (readback && ['min', 'max'].some(edge => axes.some(i => outside(box[edge][i], expected[edge][i], part.center[i])))) {
      mismatch = true
    }
    const supported = (!part.shape || part.shape === 'box') && part.role !== 'handle' && turns !== undefined
    parts.set(part.id, {box, supported})
  }
  return {parts, mismatch}
}

export function measureControlDimensions(scene, boundsById) {
  const dimensions = definitions(scene)
  if (!dimensions.length) return []
  const {parts, mismatch} = measurementParts(scene, boundsById)
  const measured = dimensions.map(d => {
    const axis = 'xyz'.indexOf(d.axis)
    const title = 'Контрольный размер «' + d.label + '». Задано ' + d.mm + ' мм'
    let start, end
    try {
      start = point(d.from, axis, parts)
      end = point(d.to, axis, parts)
    } catch (error) {
      throw new Error(title + '. ' + error.message)
    }
    const actualMm = end[axis] - start[axis]
    const deltaMm = actualMm - d.mm
    if (!(actualMm > 0) || outside(actualMm, d.mm, start[axis], end[axis])) {
      throw new Error(title + ', получилось ' + actualMm + ' мм')
    }
    return {...d, actualMm, deltaMm, start, end}
  })
  checkChains(measured)
  if (mismatch) throw new Error('Границы деталей B3D расходятся с моделью')
  return measured
}
