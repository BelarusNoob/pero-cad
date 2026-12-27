import { readFile } from 'node:fs/promises'
import { measureLayout } from './geometry-layout.mjs'
import { checkApproval, checkImportedRevision } from '../../apps/api/src/web/approval3d-ai.ts'
import {
  actualMeasurements, assertRequirements, checkRequirementText, hasLayout, parseRequirements, revisionChanges,
} from '../../apps/api/src/web/approval3d-requirements.ts'

async function readJson(path, label) {
  if (/^[\\/]{2}|^[a-z]+:\/\//iu.test(path)) throw new Error('Укажите локальный файл ' + label + '.')
  let text
  try { text = await readFile(path, 'utf8') }
  catch { throw new Error('Не удалось прочитать файл ' + label + '.') }
  try { return JSON.parse(text.replace(/^\uFEFF/u, '')) }
  catch { throw new Error('Проверьте JSON в файле ' + label + '.') }
}

const args = process.argv.slice(2)
const result = { ok: false }
try {
  const [file, parameters, base, instruction] = args
  if (!(args.length === 2 || (args.length === 4 && instruction.trim() && instruction.length <= 8000)))
    throw new Error('Запуск node --import tsx scripts/approval3d/verify.mjs <spec.json> <requirements.json> [<base-spec.json> "<правка>"]')
  const model = checkApproval(await readJson(file, 'spec.json'))
  result.actual = actualMeasurements(model.scene)
  const requirements = parseRequirements(await readJson(parameters, 'requirements.json'))
  if (hasLayout(requirements)) result.layout = measureLayout(model.scene)
  const source = base && checkApproval(await readJson(base, 'base-spec.json'))
  if (source) {
    result.changes = revisionChanges(source.scene, model.scene)
    checkRequirementText(instruction, requirements, source.scene)
  }
  assertRequirements(model.scene, requirements)
  if (source) checkImportedRevision(source.spec, model, instruction, undefined, undefined, 'verify')
  result.ok = true
} catch (error) {
  result.error = error.message
  process.exitCode = 1
}
console.log(JSON.stringify(result))
