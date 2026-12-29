import { z } from 'zod'

// Пределы размеров панелей в sketchGeometry и перемещения при обратном импорте B3D.
const mm = z.number().finite().max(1_000_000)
const panelLength = mm.gt(1e-6)

// Размеры готового короба. Ход задан отдельно и ничего не говорит о механизме.
export const drawerBoxSchema = z.object({
  bottom: z.enum(['overlay', 'insetRear']),
  wallMm: panelLength,
  bottomMm: panelLength,
  gapMm: mm.positive(),
  depthMm: panelLength,
  travelMm: z.number().finite().min(0.01).max(12_000),
  riseMm: mm.nonnegative(),
  heightMm: panelLength.optional()
}).strict().superRefine((box, ctx) => {
  const {bottom, wallMm, bottomMm, depthMm, travelMm, riseMm, heightMm} = box
  const issue = (field, message) => ctx.addIssue({code: 'custom', path: [field], message})
  const inset = bottom === 'insetRear'
  if (inset ? riseMm <= 0 : riseMm !== 0) {
    issue('riseMm', inset ? 'Задайте положительный подъём вкладного дна' : 'Для накладного дна задайте нулевой подъём')
  }
  if (travelMm > depthMm) issue('travelMm', 'Ход ящика превышает глубину короба')
  if (depthMm <= wallMm * (inset ? 1 : 2)) issue('depthMm', 'Стенки занимают всю глубину короба')
  if (inset && heightMm !== undefined && heightMm <= riseMm + bottomMm) {
    issue('heightMm', 'Оставьте место над вкладным дном ящика')
  }
})

// В эскизе B3D нормаль панели выбирается по кратчайшей оси поперёк волокон.
// Даже при равных сторонах нужно сохранить именно заданную ось толщины.
export function assertDrawerBoxPanels(scene, box) {
  const parts = new Map(scene.parts.map(p => [p.id, p]))
  for (const {id, kind} of scene.motions) {
    if (kind !== 'slide') continue
    const check = (key, axis, thickness) => {
      const part = parts.get(id + '.' + key)
      if (!part || part.motion !== id || part.role || (part.shape && part.shape !== 'box')) {
        throw new Error('Проверьте состав панелей короба ящика ' + id)
      }
      const grain = 'xyz'.indexOf(part.grain)
      const shortest = Math.min(...part.size)
      const normal = part.size.findIndex((length, i) => i !== grain && length === shortest)
      if (grain < 0 || normal !== axis || shortest !== thickness) {
        throw new Error('Проверьте толщину и направление волокон детали ящика ' + part.id + '. Нельзя сохранить плоскость панели в эскизе.')
      }
    }
    check('bottom', 1, box.bottomMm)
    check('left', 0, box.wallMm)
    check('right', 0, box.wallMm)
    check('back', 2, box.wallMm)
    if (box.bottom === 'overlay') check('front', 2, box.wallMm)
    else if (parts.has(id + '.front')) throw new Error('У короба с вкладным дном нет отдельной передней стенки')
  }
}
