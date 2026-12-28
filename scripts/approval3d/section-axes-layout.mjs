import { z } from 'zod'

export const sectionAxesSchema = z.array(z.object({
  kind: z.enum(['doors', 'drawers', 'open']),
  row: z.number().int().min(1).max(100),
  xMm: z.array(z.number().finite().positive().max(1_000_000)).min(1).max(99)
}).strict()).min(1).max(100).superRefine((entries, ctx) => {
  const keys = new Set()
  let moves = 0, seams = 0
  for (const [i, entry] of entries.entries()) {
    const {kind, row, xMm} = entry
    const key = kind + row
    if (keys.has(key)) ctx.addIssue({code: 'custom', path: [i], message: 'Повтор ряда секций'})
    keys.add(key)
    if (xMm.some((x, j) => j && x <= xMm[j - 1])) {
      ctx.addIssue({code: 'custom', path: [i, 'xMm'], message: 'Оси должны идти слева направо по возрастанию'})
    }
    if (kind !== 'open') {
      moves += xMm.length + 1
      if (row > 32) ctx.addIssue({code: 'custom', path: [i, 'row'], message: 'Допускается до 32 рядов фасадов'})
    }
    seams += xMm.length
  }
  if (moves > 32 || seams > 512) ctx.addIssue({code: 'custom', message: 'Слишком много секций для одной модели'})
})

export function mergeSectionAxes(previous, patch) {
  if (previous === undefined && patch === undefined) return
  const rows = new Map()
  for (const value of [previous, patch]) {
    if (value === undefined) continue
    for (const entry of sectionAxesSchema.parse(value)) rows.set(entry.kind + entry.row, entry)
  }
  return sectionAxesSchema.parse([...rows.values()])
}

const typeOf = col => ['pair', 'left', 'right'].includes(col.type) ? 'doors' : col.type
const labels = {doors: 'створок', drawers: 'ящиков', open: 'открытых секций'}

export function samePositions(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

// Нумерация сверху вниз учитывает и одиночные фасады без швов.
// После неоднозначной полосы нельзя переносить номера на следующие ряды того же вида.
export function sectionLayouts({bands, sectionAxes}) {
  const numbers = {doors: 0, drawers: 0, open: 0}
  const ambiguous = new Set()
  const layouts = bands.map(({columns}) => {
    const kinds = new Set(columns.map(typeOf))
    const [kind] = kinds
    const count = kind === 'drawers' ? columns[0].count ?? 1 : 1
    if (kinds.size > 1 || (kind === 'drawers' && columns.some(c => (c.count ?? 1) !== count))) {
      for (const type of kinds) ambiguous.add(type)
      return
    }
    if (kind === 'panel' || ambiguous.has(kind)) return
    const linkedRows = Array.from({length: count}, () => ++numbers[kind])
    const pairSeams = []
    let faces = 0
    for (const col of columns) {
      faces++
      if (col.type === 'pair') pairSeams.push(faces++)
    }
    if (faces < 2) return
    return {kind, linkedRows, pairSeams, seamCount: faces - 1}
  })
  for (const layout of layouts) {
    if (layout) layout.xMm = positions(layout, sectionAxes)
  }
  for (const {kind, row} of sectionAxes ?? []) {
    if (!layouts.some(l => l?.kind === kind && l.linkedRows.includes(row))) {
      throw new Error('Проверьте оси ряда ' + row + ' ' + labels[kind] + '. Нужен однородный ярус хотя бы с одним швом или перегородкой.')
    }
  }
  return layouts
}

export function positions({kind, linkedRows, seamCount}, entries) {
  const group = entries?.filter(e => e.kind === kind && linkedRows.includes(e.row))
  if (!group?.length) return
  const {xMm, row} = group[0]
  if (group.length !== linkedRows.length || group.some(e => !samePositions(xMm, e.xMm))) {
    throw new Error('У рядов ящиков ' + linkedRows.join(', ') + ' общие перегородки. Задайте одинаковые оси для всех этих рядов.')
  }
  if (xMm.length !== seamCount) {
    throw new Error('Проверьте оси ряда ' + row + ' ' + labels[kind] + '. Число внутренних осей должно быть ' + seamCount + '.')
  }
  return xMm
}

export function sectionWidths({kind, linkedRows, xMm, pairSeams}, left, right) {
  const label = ' ряда ' + linkedRows[0] + ' ' + labels[kind]
  if (xMm[0] <= left || xMm.at(-1) >= right) {
    throw new Error('Укажите оси' + label + ' строго между боковинами на отметках ' + left + ' и ' + right + ' мм.')
  }
  const points = [left, ...xMm, right]
  const widths = []
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1]
    if (pairSeams.includes(i)) {
      // Для ввода допускается лишь шум представления числа, без подгонки по допуску обмера.
      const middle = (start + points[i + 1]) / 2
      if (Math.abs(points[i] - middle) > Math.min(1e-8, Number.EPSILON * 16 * Math.max(1, right))) {
        throw new Error('Шов ' + i + label + ' проходит внутри пары. Уточните середину между ' + start + ' и ' + points[i + 1] + ' мм.')
      }
      i++
    }
    widths.push(points[i] - start)
  }
  return widths
}
