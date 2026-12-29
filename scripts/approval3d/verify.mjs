import { basename, dirname, join, resolve } from 'node:path'
import { checkSavedControls, readLocalJson as readJson, sameJson, savedRecipePath } from './cli-files.mjs'
import { measureLayout } from './geometry-layout.mjs'
import { assertControlDimensionsPreserved, measureControlDimensions } from './geometry-controls.mjs'
import { checkApproval, checkImportedRevision, resizeApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.ts'
import { assembleCarcass, recipeThickness } from '../../apps/api/src/web/approval3d-carcass.ts'
import { checkDrawerBoxes } from '../../apps/api/src/web/approval3d-drawer-box.ts'
import {
  actualMeasurements, assertRequirements, checkRequirementText, hasLayout, parseRequirements, revisionChanges,
} from '../../apps/api/src/web/approval3d-requirements.ts'

// Только у сохранённой редакции есть привязка плоского списка деталей к рецепту.
async function savedRevision(file, model) {
  const folder = dirname(resolve(file))
  const version = basename(folder).toLowerCase()
  if (basename(file).toLowerCase() !== 'spec.json' || !/^v\d{3,}$/u.test(version)) return
  const metadata = await readJson(join(folder, 'metadata.json'), 'metadata.json')
  if (metadata?.version !== version || metadata.name !== model.scene.name || !Array.isArray(metadata.sources) ||
      typeof metadata.createdAt !== 'string' || !Number.isFinite(Date.parse(metadata.createdAt)))
    throw new Error('Проверьте номер редакции и metadata.json.')
  const recipeFile = await savedRecipePath(folder, metadata)
  const recipe = recipeFile ? await readJson(recipeFile, 'recipe.json') : undefined
  const scene = await readJson(join(folder, 'scene.json'), 'scene.json')
  checkSavedControls(metadata, scene, recipe)
  if (!sameJson(scene, model.scene)) throw new Error('Сохранённая сцена расходится со спецификацией редакции.')
  return {recipe}
}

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
  const original = source && (await savedRevision(base, source))?.recipe
  const target = await savedRevision(file, model)
  let construction = target?.recipe
  let priorBox = original?.drawerBox
  let requested = requirements?.carcassThicknessMm
  if (source) {
    if (!resize) checkDrawerBoxes({...source, recipe: original}, undefined, true)
    if (recipeThickness(original) !== undefined) assembleCarcass({...source, recipe: original})
    assertControlDimensionsPreserved(source.scene, model.scene)
    result.changes = revisionChanges(source.scene, model.scene)
    if (!resize) checkRequirementText(instruction, requirements, source.scene)
  }
  assertRequirements(model.scene, requirements)
  if (resize) {
    const input = await readJson(recipe, 'base-recipe.json')
    if (original !== undefined && !sameJson(input, original))
      throw new Error('Рецепт не совпадает с сохранённым в исходной редакции.')
    checkDrawerBoxes({...source, recipe: input}, undefined, true)
    priorBox = input.drawerBox
    const expected = resizeApprovalRecipe(source.spec, input, requirements)
    if (!sameJson(candidate, expected.spec) || !sameJson(model.scene, expected.scene))
      throw new Error('Редакция отличается от пересчёта по исходному рецепту и указанным замерам.')
    requested ??= recipeThickness(expected.recipe)
    if (target && requested !== undefined && recipeThickness(construction) !== requested)
      throw new Error('Сохраните выбранную толщину корпуса в рецепте новой редакции.')
    if (!target) construction = expected.recipe
  } else if (source) {
    requested ??= recipeThickness(original)
    if (priorBox ? !target : recipeThickness(original) !== undefined) construction ??= original
    checkImportedRevision(source.spec, model, instruction, undefined, undefined, 'verify', construction)
  }
  if (priorBox && !sameJson(construction?.drawerBox, priorBox))
    throw new Error('Сохраните схему и замеры коробов в рецепте новой редакции.')
  checkDrawerBoxes({...model, recipe: construction}, requirements, true)
  if (requested !== undefined || recipeThickness(construction) !== undefined) {
    const {thicknessMm, panelCount} = assembleCarcass({...model, recipe: construction}, requested)
    result.carcass = {thicknessMm, panelCount}
  }
  result.ok = true
} catch (error) {
  result.error = error.message
  process.exitCode = 1
}
console.log(JSON.stringify(result))
