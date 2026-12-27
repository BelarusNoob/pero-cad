import { planarContact, prismBounds } from './geometry-contour.mjs'
import { sceneErrors } from './geometry-schema.mjs'
import { measureControlDimensions } from './geometry-controls.mjs'
import { Box3, Euler, Matrix3, Matrix4, Vector3 } from 'three'
import { OBB } from 'three/addons/math/OBB.js'

const epsilon = 0.01

function placement(part, shift) {
  const turn = new Euler(...(part.rotation ?? [0, 0, 0]))
  const matrix = new Matrix4().makeRotationFromEuler(turn).setPosition(...part.center)
  if (shift) matrix.premultiply(shift)
  const half = new Vector3(...part.size).multiplyScalar(0.5)
  const bounds = new Box3(half.clone().negate(), half.clone()).applyMatrix4(matrix)
  const obb = new OBB(new Vector3().setFromMatrixPosition(matrix), half.multiplyScalar(1 - epsilon / Math.max(...part.size)), new Matrix3().setFromMatrix4(matrix))
  if (part.shape === 'prism') prismBounds(part, matrix, bounds)
  return {part, bounds, obb, matrix}
}

// Для уже проверенной редакции измеряем закрытую модель без повторной симуляции открывания.
export function overallSize(scene) {
  const total = new Box3()
  for (const part of scene.parts) total.union(placement(part).bounds)
  return total.getSize(new Vector3()).toArray()
}

function transform(motion, fraction) {
  if (motion.kind === 'slide') {
    return new Matrix4().makeTranslation(...motion.delta.map(v => fraction * v))
  }
  const [x, y, z] = motion.pivot
  return new Matrix4().makeTranslation(x, y, z)
    .multiply(new Matrix4().makeRotationY(motion.angle * fraction))
    .multiply(new Matrix4().makeTranslation(-x, -y, -z))
}

// Проверяем оба конца хода, открывание по одному и вместе, а также движение рядом с уже открытым соседом.
function checkMotion(solids, motions, errors, warnings) {
  const count = Math.min(240, Math.ceil(Math.max(0, ...motions.map(m =>
    m.kind === 'slide' ? Math.hypot(...m.delta) / 5 : Math.abs(m.angle) * 180 / Math.PI))))
  const pose = t => {
    const matrices = new Map(motions.map(m => [m.id, transform(m, t)]))
    return solids.map(s => s.part.motion ? placement(s.part, matrices.get(s.part.motion)) : s)
  }
  const opened = pose(1)
  const pairs = []
  for (let i = 0; i < solids.length; i++) {
    for (let j = i + 1; j < solids.length; j++) {
      const a = solids[i], b = solids[j]
      if (overlap(a, b, 0)) continue
      if (a.part.motion !== b.part.motion) pairs.push([i, j])
    }
  }

  function overlap(a, b, t) {
    if (!a.bounds.intersectsBox(b.bounds) || !a.obb.intersectsOBB(b.obb)) return false
    const detail = a.part.id + ' и ' + b.part.id + (t ? ' при открывании на ' + Math.round(t * 100) + '%' : ' в закрытом виде')
    const prism = a.part.outline || b.part.outline
    const contact = prism && planarContact(a, b)
    if (contact === false) return false
    const approximate = (prism && contact === undefined) || [a.part, b.part].some(p => p.shape === 'cylinder' || p.shape === 'sphere')
    if (approximate) warnings.push('Проверьте пересечение габаритов ' + detail)
    else errors.push('Пересечение деталей ' + detail)
    return true
  }
  for (let k = 1; k <= count && pairs.length; k++) {
    const t = k / count
    const current = k === count ? opened : pose(t)
    for (let p = pairs.length - 1; p >= 0; p--) {
      const [i, j] = pairs[p]
      const a = current[i], b = current[j]
      const both = a.part.motion && b.part.motion
      if (overlap(a, b, t) || (both && (overlap(a, solids[j], t) || overlap(solids[i], b, t)
          || overlap(a, opened[j], t) || overlap(opened[i], b, t)))) {
        pairs.splice(p, 1)
      }
    }
  }
  return count
}

export function inspect(scene) {
  const errors = sceneErrors(scene)
  const warnings = []
  if (errors.length) return {ok: false, errors, warnings}
  const total = new Box3()
  const body = new Box3()
  const solids = scene.parts.map(p => placement(p))
  for (const {part, bounds} of solids) {
    total.union(bounds)
    if (part.role !== 'handle') body.union(bounds)
    scene.size.forEach((extent, i) => {
      const min = bounds.min.getComponent(i)
      const max = bounds.max.getComponent(i)
      const handle = i === 2 && part.role === 'handle'
      if (min < -epsilon || (!handle && max > extent + epsilon)) {
        errors.push(part.id + ' выходит за габарит по оси ' + 'XYZ'[i])
      }
    })
  }
  const steps = checkMotion(solids, scene.motions, errors, warnings)
  const step = scene.motions.map(m => m.kind === 'slide'
    ? {id: m.id, mm: Math.hypot(...m.delta) / steps}
    : {id: m.id, degrees: Math.abs(m.angle) * 180 / Math.PI / steps})
  const overallSize = total.getSize(new Vector3()).toArray()
  const bodySize = body.getSize(new Vector3()).toArray()
  const fields = ['width', 'height', 'depth']
  scene.size.forEach((extent, i) => {
    if (body.min.getComponent(i) > epsilon || body.max.getComponent(i) < extent - epsilon) {
      const confirmed = scene.dimensionSources?.[fields[i]] === 'confirmed'
      const message = 'Проверьте габарит по оси ' + 'XYZ'[i] + ' от 0 до ' + extent + ' мм. По модели от '
        + body.min.getComponent(i).toFixed(2) + ' до ' + body.max.getComponent(i).toFixed(2) + ' мм'
      if (confirmed) errors.push(message)
      else warnings.push(message)
    }
  })
  const checks = {errors, warnings, bodySize, overallSize, steps, step}
  if (scene.controlDimensions) {
    try {
      checks.controlDimensions = measureControlDimensions(scene)
    } catch (error) {
      errors.push(error.message)
    }
  }
  return {ok: errors.length === 0, ...checks}
}
