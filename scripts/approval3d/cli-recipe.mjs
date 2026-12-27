import { frontPlane } from '../../apps/api/src/web/approval3d-ai-depth.ts'
import { checkImportLimits, maxSpecBytes } from '../../apps/api/src/web/approval3d-ai-limits.ts'
import { readRecipeSpec } from '../../apps/api/src/web/approval3d-ai-recipe.ts'

export function toSpec(input) {
  const spec = readRecipeSpec(input)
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
  if (input.confirmedBodyDepth !== undefined)
    verify('глубину без ручек', input.confirmedBodyDepth, bodySize[2])
  if (input.confirmedFrontDepth !== undefined)
    verify('глубину до фасада', input.confirmedFrontDepth, frontPlane(scene))
  if (input.confirmedOverallDepth !== undefined)
    verify('полную глубину с ручками', input.confirmedOverallDepth, overallSize[2])
  if (depthToBody) verify('глубину без ручек', depth, bodySize[2])
  else if (!depthToFront) verify('полную глубину с ручками', depth, overallSize[2])
  if (depthToFront || frontDepth !== undefined) {
    verify('глубину до фасада', depthToFront ? depth : frontDepth, frontPlane(scene))
  }
}
