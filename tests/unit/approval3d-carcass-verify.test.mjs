import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { jsonHash } from '../../scripts/approval3d/cli-files.mjs'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const recipe = {
  kind: 'case', name: 'Комод', size: [600, 720, 440], carcassThicknessMm: 16,
  bands: [{columns: [{type: 'drawers', count: 2}]}],
}
const spec = {
  name: 'Стеллаж', size: recipe.size,
  cabinets: [{id: 'case', sections: [{rows: [{kind: 'open', shelves: 1}]}]}],
}
const read = file => JSON.parse(readFileSync(file, 'utf8'))
function write(file, value) {
  writeFileSync(file, JSON.stringify(value))
  return file
}

function run(script, code, ...args) {
  // При корректной редакции sketch должен дойти до проверки пути к экспортёру.
  const env = script === 'sketch' ? {...process.env, BAZIS_B3D_EXPORTER: join(args[0], 'unused-exporter')} : process.env
  const {status, stdout, stderr} = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/' + script + '.mjs', ...args],
    {cwd, encoding: 'utf8', timeout: 30000, env})
  assert.equal(status, code, stderr || stdout)
  const data = JSON.parse(stdout || stderr)
  if (script === 'verify') assert.equal(data.ok, code === 0)
  return data
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pero-plates-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const input = join(dir, 'spec.json')
  const task = carcassThicknessMm => write(join(dir, 'requirements.json'), {carcassThicknessMm})
  const first = () => run('cli', 0, 'recipe', write(join(dir, 'recipe.json'), recipe), join(dir, 'Проект')).directory
  return {dir, input, task, first}
}

test('verify сверяет все плиты полной схемы и не принимает деталь с похожим именем', t => {
  const {input, task} = workspace(t)
  write(input, spec)
  assert.match(run('verify', 1, input, task(16)).error, /толщин/iu)
  const checked = run('verify', 0, input, task(18))
  assert.deepEqual(checked.carcass, {thicknessMm: 18, panelCount: 5})
  assert.equal('carcassThicknessMm' in checked.actual, false)
  assert.equal('carcass' in run('verify', 0, input, task()), false)
  write(input, {name: 'Боковина', size: [16, 720, 440], parts: [
    {id: 'case.left', name: 'Боковина', material: 'oak', min: [0, 0, 0], size: [16, 720, 440]},
  ]})
  assert.match(run('verify', 1, input, task(16)).error, /толщин/iu)
})

test('verify сверяет сохранённые рецепт и сцену даже без замера в задании', t => {
  const {input, task, first} = workspace(t)
  const dir = first()
  const file = join(dir, 'spec.json')
  assert.match(run('verify', 1, file, task(18)).error, /толщин/iu)
  assert.deepEqual(run('verify', 0, file, task()).carcass, {thicknessMm: 16, panelCount: 4})
  assert.deepEqual(run('verify', 0, file, task(16)).carcass, {thicknessMm: 16, panelCount: 4})
  // Соседний файл вне редакции не доказывает происхождение деталей.
  assert.match(run('verify', 1, write(input, read(file)), task(16)).error, /толщин/iu)
  const sceneFile = join(dir, 'scene.json')
  const scene = read(sceneFile)
  const shifted = structuredClone(scene)
  shifted.parts.find(item => item.id === 'unit.b1.left').center[0] += 1
  write(sceneFile, shifted)
  assert.match(run('verify', 1, file, task()).error, /сцен/iu)
  write(sceneFile, scene)
  write(join(dir, 'recipe.json'), {...recipe, questions: ['Изменённый вопрос']})
  assert.match(run('verify', 1, file, task()).error, /рецепт/iu)
})

test('verify проверяет смену одной толщины и не позволяет подменить исходный рецепт пересчёта', t => {
  const {dir, task, first} = workspace(t)
  const base = first()
  const change = task(16.125)
  const next = run('cli', 0, 'resize', base, change).directory
  const verify = (status, recipeFile) => run('verify', status, join(next, 'spec.json'), change,
    '--resize-from', join(base, 'spec.json'), '--recipe', recipeFile)
  assert.deepEqual(verify(0, join(base, 'recipe.json')).carcass, {thicknessMm: 16.125, panelCount: 4})
  const replacement = write(join(dir, 'copy.json'), {...recipe, handle: 'none'})
  assert.match(verify(1, replacement).error, /рецепт/iu)
})

test('пересчёт одной ширины требует сохранить замер в целевом рецепте', t => {
  const {dir, first} = workspace(t)
  const base = first()
  const change = write(join(dir, 'width.json'), {width: 630})
  const next = run('cli', 0, 'resize', base, change).directory
  const verify = code => run('verify', code, join(next, 'spec.json'), change,
    '--resize-from', join(base, 'spec.json'), '--recipe', join(base, 'recipe.json'))
  assert.deepEqual(verify(0).carcass, {thicknessMm: 16, panelCount: 4})
  const file = join(next, 'recipe.json')
  const meta = join(next, 'metadata.json')
  const altered = {...read(file), carcassThicknessMm: undefined}
  write(file, altered)
  write(meta, {...read(meta), recipeSha256: jsonHash(altered)})
  assert.match(verify(1).error, /рецепт|толщин/iu)
  unlinkSync(file)
  write(meta, {...read(meta), recipeSha256: undefined})
  assert.match(verify(1).error, /рецепт|толщин/iu)
})

for (const script of ['verify', 'sketch']) {
  test(script + ' отличает прежнюю редакцию без рецепта от потери отпечатка и подмены пути', t => {
    const {dir, input, task, first} = workspace(t)
    const base = first()
    const file = join(base, 'recipe.json')
    const meta = join(base, 'metadata.json')
    write(meta, {...read(meta), recipeSha256: undefined})
    const check = () => script === 'verify' ? run('verify', 1, join(base, 'spec.json'), task()).error
      : run('sketch', 1, base, join(dir, 'ЭСКИЗ-комод.b3d')).error
    assert.match(check(), /рецепт/iu)
    unlinkSync(file)
    mkdirSync(file)
    assert.match(check(), /рецепт/iu)
    rmdirSync(file)
    const other = join(dir, 'Другая папка')
    mkdirSync(other)
    symlinkSync(other, file, 'junction')
    assert.match(check(), /рецепт/iu)
    const old = run('cli', 0, 'build', write(input, spec), join(dir, 'Стеллаж')).directory
    if (script === 'verify') assert.equal(run('verify', 0, join(old, 'spec.json'), task()).ok, true)
    else assert.match(run('sketch', 1, old, join(dir, 'ЭСКИЗ-стеллаж.b3d')).error, /экспортёр/iu)
  })
}
