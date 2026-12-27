import { frontPlane } from '../../apps/api/src/web/approval3d-ai-depth.ts'
import { checkImportLimits, maxSpecBytes } from '../../apps/api/src/web/approval3d-ai-limits.ts'
import { recipeSpec } from './recipe.mjs'

export function toSpec(input) {
  // recipeSpec проверяет исходник через parseRecipe до расчёта деталей.
  const spec = recipeSpec(input)
  const {size, depthToBody, depthToFront, frontDepth, dimensionSources} = input
  const source = dimensionSources?.depth ?? 'assumed'
  if (source === 'confirmed') {
    if (!depthToBody && !depthToFront) spec.confirmedOverallDepth = size[2]
    if (depthToFront || frontDepth !== undefined) spec.confirmedFrontDepth = depthToFront ? size[2] : frontDepth
  }
  // Вычитание ручек или добавление свеса не делает оценку по фото точнее.
  if (source === 'assumed' && spec.dimensionSources?.depth === 'calculated') spec.dimensionSources.depth = 'assumed'
  checkImportLimits(spec)
  if (Buffer.byteLength(JSON.stringify(spec, null, 2) + '\n') > maxSpecBytes) {
    throw new Error('Для импорта в веб сократите spec.json до 512 КиБ.')
  }
  return spec
}

function verify(label, expected, actual) {
  if (!Number.isFinite(actual) || Math.abs(expected - actual) > 0.01) {
    throw new Error('Проверьте ' + label + '. Ожидается ' + expected + ' мм, по модели ' + actual + ' мм.')
  }
}

export function checkSizes(input, scene, {bodySize, overallSize}) {
  const {size: [width, height, depth], depthToBody, depthToFront, frontDepth} = input
  verify('ширину', width, overallSize[0])
  verify('высоту', height, overallSize[1])
  verify('глубину модели без ручек', scene.size[2], bodySize[2])
  if (depthToBody) verify('глубину без ручек', depth, bodySize[2])
  else if (!depthToFront) verify('полную глубину с ручками', depth, overallSize[2])
  if (depthToFront || frontDepth !== undefined) {
    verify('глубину до фасада', depthToFront ? depth : frontDepth, frontPlane(scene))
  }
}
