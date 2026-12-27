import { readLocalJson as readJson, sameJson } from './cli-files.mjs'
import { measureLayout } from './geometry-layout.mjs'
import { assertControlDimensionsPreserved, measureControlDimensions } from './geometry-controls.mjs'
import { checkApproval, checkImportedRevision, resizeApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.ts'
import {
  actualMeasurements, assertRequirements, checkRequirementText, hasLayout, parseRequirements, revisionChanges,
} from '../../apps/api/src/web/approval3d-requirements.ts'

const args = process.argv.slice(2)
const result = { ok: false }
try {
  const [file, parameters, third, fourth, option, recipe] = args
  const resize = third === '--resize-from'
  const base = resize ? fourth : third
  const instruction = resize ? undefined : fourth
  if (!(args.length === 2 || (args.length === 4 && base && instruction?.trim() && instruction.length <= 8000) ||
      (resize && args.length === 6 && option === '--recipe' && base && recipe)))
    throw new Error('Запуск node --import tsx scripts/approval3d/verify.mjs <spec.json> <requirements.json> [<base-spec.json> "<правка>" | --resize-from <base-spec.json> --recipe <base-recipe.json>]')
  const candidate = await readJson(file, 'spec.json')
  const model = checkApproval(candidate)
  result.actual = actualMeasurements(model.scene)
  const controls = measureControlDimensions(model.scene)
  if (controls.length) result.controlDimensions = controls
  const requirements = parseRequirements(await readJson(parameters, 'requirements.json'))
  if (hasLayout(requirements)) result.layout = measureLayout(model.scene)
  const source = base && checkApproval(await readJson(base, 'base-spec.json'))
  if (source) {
    assertControlDimensionsPreserved(source.scene, model.scene)
    result.changes = revisionChanges(source.scene, model.scene)
    if (!resize) checkRequirementText(instruction, requirements, source.scene)
  }
  assertRequirements(model.scene, requirements)
  if (resize) {
    const expected = resizeApprovalRecipe(source.spec, await readJson(recipe, 'base-recipe.json'), requirements)
    if (!sameJson(candidate, expected.spec) || !sameJson(model.scene, expected.scene))
      throw new Error('Редакция отличается от пересчёта по исходному рецепту и указанным замерам.')
  } else if (source) checkImportedRevision(source.spec, model, instruction, undefined, undefined, 'verify')
  result.ok = true
} catch (error) {
  result.error = error.message
  process.exitCode = 1
}
console.log(JSON.stringify(result))
