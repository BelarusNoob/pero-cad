import { validOutline } from './geometry-contour.mjs'
import { z } from 'zod'

export const maxParts = 1000
const text = z.string().trim().min(1)
const id = text.refine(v => !['__proto__', 'prototype', 'constructor'].includes(v), 'Недопустимый ключ')
const num = z.number().finite()
const length = num.positive()
const vector = z.tuple([num, num, num])
const size = z.tuple([length, length, length])
const grain = z.enum(['x', 'y', 'z'])
const material = z.object({
  name: text.optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  texture: z.enum(['wood', 'plain', 'metal', 'glass', 'stone']).optional(),
  roughness: num.min(0).max(1).optional()
}).strict()

const part = z.object({
  id, name: text, center: vector, size, material: id, grain: grain.optional(),
  motion: id.optional(), role: z.literal('handle').optional(), rotation: vector.optional(),
  outline: z.array(z.tuple([num, num])).min(3).max(512).optional(),
  shape: z.enum(['box', 'sphere', 'cylinder', 'prism']).optional(), radius: num.nonnegative().optional()
}).strict()

const motion = z.discriminatedUnion('kind', [
  z.object({id, name: text, kind: z.literal('slide'), delta: vector.refine(v => v.some(Boolean), 'Нулевой ход')}).strict(),
  z.object({id, name: text, kind: z.literal('hinge'), pivot: vector, angle: num.refine(a => a && Math.abs(a) <= 2 * Math.PI, 'Проверьте угол в радианах')}).strict()
])

const source = z.enum(['assumed', 'calculated', 'confirmed'])
const scene = z.object({
  name: text, size, materials: z.record(id, material),
  parts: z.array(part).min(1).max(maxParts), motions: z.array(motion).max(maxParts),
  assumptions: z.array(text).optional(), questions: z.array(text).optional(),
  view: z.object({azimuth: num.min(-Math.PI).max(Math.PI), elevation: num.min(-Math.PI / 2).max(Math.PI / 2)}).strict().optional(),
  dimensionSources: z.object({width: source, height: source, depth: source}).partial().strict().optional()
})

function issues(result) {
  return result.error.issues.map(i => {
    const path = i.path.join('.') || 'Модель'
    if (i.code === 'unrecognized_keys') return path + ' содержит лишние поля ' + i.keys.join(', ')
    return path + ' — ' + (i.code === 'custom' ? i.message : 'проверьте тип и допустимое значение')
  })
}

export function sceneErrors(value) {
  const result = scene.safeParse(value)
  if (!result.success) return issues(result)
  const errors = []
  const parts = new Set()
  const motions = new Set()
  const used = new Set()
  for (const m of value.motions) {
    if (motions.has(m.id)) errors.push('Повтор движения ' + m.id)
    motions.add(m.id)
  }
  for (const p of value.parts) {
    if (parts.has(p.id)) errors.push('Повтор детали ' + p.id)
    parts.add(p.id)
    if (!Object.hasOwn(value.materials, p.material)) errors.push(p.id + ' ссылается на неизвестный материал ' + p.material)
    if (p.motion) {
      if (!motions.has(p.motion)) errors.push(p.id + ' ссылается на неизвестное движение ' + p.motion)
      used.add(p.motion)
    }
    if (p.shape === 'prism' ? !validOutline(p) : p.outline !== undefined) errors.push('Проверьте контур outline и размер ' + p.id)
    if (p.radius && p.shape && p.shape !== 'box') errors.push('Скругление рёбер доступно для прямоугольной детали ' + p.id)
    if (p.radius > Math.min(...p.size) / 2) errors.push('Слишком большой радиус у детали ' + p.id)
  }
  for (const m of motions) if (!used.has(m)) errors.push('Нет деталей для движения ' + m)
  return errors
}

const handleType = z.enum(['bar', 'knob', 'none'])
const handle = z.union([handleType, z.object({
  type: handleType, material: id.optional(), width: length.optional(),
  vertical: z.boolean().optional(), offsetX: num.optional(), offsetY: num.optional()
}).strict()])
const count = num.int().positive().max(100)
const row = z.object({
  name: text.optional(), height: length.optional(), count: count.optional(),
  kind: z.enum(['door', 'drawer', 'open', 'panel']),
  material: id.optional(), grain: grain.optional(), radius: num.nonnegative().optional(),
  shelves: count.or(z.literal(0)).optional(), handle: handle.optional(),
  hinge: z.enum(['left', 'right', 'pair']).optional(), angle: length.max(Math.PI).optional(),
  travel: length.optional(), boxHeight: length.optional(), boxDepth: length.optional()
}).strict().superRefine((r, ctx) => {
  const forbid = (...keys) => {
    for (const key of keys) {
      if (r[key] !== undefined) ctx.addIssue({code: 'custom', path: [key], message: 'Не применяется к ряду ' + r.kind})
    }
  }
  if (r.kind === 'drawer') forbid('shelves')
  else forbid('boxHeight', 'boxDepth', 'travel')
  if (r.kind !== 'door') forbid('hinge', 'angle')
  if (r.kind === 'open' || r.kind === 'panel') forbid('handle')
  if (r.kind === 'open') forbid('material', 'grain', 'radius')
})
const cabinet = z.object({
  id, origin: vector.optional(), size: size.optional(), thickness: length.optional(),
  frontThickness: length.optional(), back: num.nonnegative().optional(), gap: num.nonnegative().optional(),
  plinth: num.nonnegative().optional(), plinthMaterial: id.optional(), plinthInset: num.nonnegative().optional(),
  shelfInset: num.nonnegative().optional(),
  body: id.optional(), front: id.optional(), inside: id.optional(), handle: handle.optional(),
  sections: z.array(z.object({width: length.optional(), rows: z.array(row).min(1).max(100)}).strict()).min(1).max(100)
}).strict()

const custom = part.extend({center: vector.optional(), min: vector.optional()})
  .refine(p => Boolean(p.center) !== Boolean(p.min), 'Задайте одну точку center или min')
const spec = scene.extend({
  parts: z.array(custom).max(maxParts).optional(),
  motions: scene.shape.motions.optional(), materials: scene.shape.materials.optional(),
  cabinets: z.array(cabinet).optional(),
  overrides: z.record(id, part.pick({material: true, grain: true, radius: true}).partial()).optional()
})

export function parseSpec(input) {
  const result = spec.safeParse(input)
  if (!result.success) throw new Error(issues(result).join('\n'))
  return result.data
}
