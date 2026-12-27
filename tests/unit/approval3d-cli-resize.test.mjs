import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const cabinet = {
  kind: 'case', name: 'Шкаф для нот', size: [720, 880, 370], top: 'overhang',
  bands: [{columns: [{type: 'pair', count: 1}]}], handle: 'bar', wood: ['front'],
}
const sizes = {width: 860, height: 940, depth: 420}
const read = (dir, key) => JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8').replace(/^\uFEFF/u, ''))
const write = (file, data) => {
  writeFileSync(file, '\uFEFF' + JSON.stringify(data))
  return file
}

function run(script, status, ...args) {
  const {status: code, stderr, stdout} = spawnSync(process.execPath,
    ['--import', 'tsx', 'scripts/approval3d/' + script + '.mjs', ...args], {cwd, encoding: 'utf8', timeout: 30000})
  assert.equal(code, status, stderr + stdout)
  return JSON.parse(stdout || stderr)
}
const cli = (...args) => run('cli', 0, ...args)
const failure = (...args) => run('cli', 1, ...args).error

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pero-resize-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const folder = join(dir, 'Проект')
  const input = write(join(dir, 'вход.json'), cabinet)
  const measurements = write(join(dir, 'замеры.json'), {...sizes, handles: 2})
  const base = cli('recipe', input, folder, '--source', write(join(dir, 'эскиз.png'), '1')).directory
  const recipe = join(base, 'recipe.json')
  return {dir, folder, input, measurements, base, recipe}
}

test('resize от ранней редакции сохраняет её источники и сравнивает с ней все детали', t => {
  const {dir, folder, input, measurements, base} = workspace(t)
  const snapshot = readdirSync(base).map(file => readFileSync(join(base, file)))
  cli('recipe', write(input, {...cabinet, handle: 'none'}), folder, '--source', write(join(dir, 'вид.png'), '2'))
  const result = cli('resize', base, measurements, '--note', 'Замеры на месте')
  assert.equal(result.directory, join(folder, 'v003'))
  assert.match(readFileSync(result.html, 'utf8'), /^<!doctype html>/i)
  assert.deepEqual(result.checks.overallSize, [860, 940, 420])
  assert.deepEqual(result.checks.bodySize, [860, 940, 404])
  assert.deepEqual(read(result.directory, 'recipe').size, result.checks.overallSize)
  assert.deepEqual(read(result.directory, 'checks'), result.checks)
  assert.deepEqual(read(result.directory, 'changes'), result.changes)
  assert.deepEqual(result.changes.added, [])
  assert.deepEqual(result.changes.removed, [])
  assert.ok(result.changes.changed.includes('top'))
  assert.ok(result.changes.motions.changed.length)
  assert.equal(read(result.directory, 'scene').materials.front.texture, 'wood')
  assert.equal(read(result.directory, 'spec').confirmedOverallDepth, 420)
  const {revisions} = cli('history', folder)
  assert.deepEqual(revisions.map(r => [r.version, r.previous]), [['v001', null], ['v002', 'v001'], ['v003', 'v001']])
  assert.equal(revisions[2].note, 'Замеры на месте')
  assert.equal(revisions[1].sources.length, 2)
  assert.deepEqual(revisions[2].sources, revisions[0].sources)
  assert.deepEqual(readdirSync(base).map(file => readFileSync(join(base, file))), snapshot)
  const next = cli('resize', result.directory, write(measurements, {width: 900}))
  assert.deepEqual(next.checks.overallSize, [900, 940, 420])
})

test('после точечной перекраски нужен явный рецепт, назначения сохраняются и сверяются', t => {
  const {folder, input, base, measurements, recipe} = workspace(t)
  const id = read(base, 'scene').parts.find(p => p.id.endsWith('.face')).id
  const original = read(base, 'spec')
  original.materials.tint = {...original.materials.front, color: '#765432'}
  original.overrides = {[id]: {material: 'tint'}}
  original.view = {azimuth: 0.3, elevation: 0.5}
  const painted = cli('build', write(input, original), folder).directory
  assert.match(failure('resize', painted, measurements), /рецепт|recipe/iu)
  const {directory} = cli('resize', painted, measurements, '--recipe', recipe)
  const spec = read(directory, 'spec')
  assert.deepEqual(spec.overrides, original.overrides)
  assert.deepEqual(spec.materials, original.materials)
  assert.equal(read(directory, 'scene').parts.find(p => p.id === id).material, 'tint')
  assert.deepEqual(spec.view, original.view)
  const args = ['--resize-from', join(painted, 'spec.json'), '--recipe', recipe]
  const verified = run('verify', 0, join(directory, 'spec.json'), measurements, ...args)
  assert.equal(verified.ok, true)
  assert.equal(verified.actual.depth, 420)
  assert.equal(verified.layout.handles, 2)
  assert.ok(verified.changes.geometry > 0)
  const bad = data => run('verify', 1, write(input, data), measurements, ...args)
  assert.equal(bad({...spec, overrides: {}}).ok, false)
  assert.equal(bad({...spec, _approvalRecipe: cabinet}).ok, false)
  const drift = structuredClone(spec)
  drift.motions[0].angle *= 0.9
  assert.equal(bad(drift).ok, false)
  assert.equal(run('verify', 1, write(input, spec), measurements, ...args, 'Измените цвет').ok, false)
  write(measurements, {width: sizes.width})
  assert.equal(bad(spec).ok, false)
})

test('resize отказывает при противоречии, подмене основы и расхождении со сценой без записи', t => {
  const {folder, input, measurements, base, recipe} = workspace(t)
  assert.match(failure('resize', base, write(measurements, {...sizes, handles: 1})), /руч/iu)
  assert.match(failure('resize', base, write(measurements, {doors: 2})), /габарит|размер|ширин/iu)
  write(measurements, sizes)
  const alien = {...cabinet, bands: [{columns: [{type: 'pair', count: 2}]}]}
  assert.match(failure('resize', base, measurements, '--recipe', write(input, alien)), /основ|рецепт|конструкц/iu)
  write(recipe, alien)
  assert.match(failure('resize', base, measurements), /основ|рецепт|конструкц/iu)
  write(recipe, cabinet)
  const scene = read(base, 'scene')
  scene.parts[0].size[0] -= 1
  write(join(base, 'scene.json'), scene)
  assert.match(failure('resize', base, measurements), /сцен/iu)
  assert.deepEqual(readdirSync(folder), ['v001'])
})

test('resize не переходит в проект через ссылку', t => {
  const {dir, folder, measurements} = workspace(t)
  const alias = join(dir, 'ссылка')
  symlinkSync(folder, alias, 'junction')
  assert.match(failure('resize', join(alias, 'v001'), measurements), /ссыл/iu)
  assert.deepEqual(readdirSync(folder), ['v001'])
})

test('при повреждённой последней редакции resize не продолжает историю от старой базы', t => {
  const {folder, base, measurements} = workspace(t)
  const broken = join(folder, 'v002')
  mkdirSync(broken)
  write(join(broken, 'metadata.json'), {})
  assert.match(failure('resize', base, measurements), /редакц/iu)
  assert.deepEqual(readdirSync(folder), ['v001', 'v002'])
})

test('при пересборке рецепта сохраняются оба замера, включая подтверждённую глубину без ручек', t => {
  const {folder, input, measurements} = workspace(t)
  const source = {...cabinet, depthToBody: true, dimensionSources: {depth: 'confirmed'}}
  const base = cli('recipe', write(input, source), folder)
  assert.deepEqual(base.checks.overallSize, [720, 880, 386])
  const resized = cli('resize', base.directory, write(measurements, {width: 860, depth: 386}))
  const recipe = read(resized.directory, 'recipe')
  assert.equal(recipe.depthToBody, true)
  assert.equal(recipe.confirmedOverallDepth, 386)
  const restored = cli('recipe', join(resized.directory, 'recipe.json'), folder)
  const spec = read(restored.directory, 'spec')
  assert.equal(spec.confirmedOverallDepth, 386)
  assert.equal(spec.dimensionSources.depth, 'confirmed')
  assert.deepEqual(spec.size, [860, 880, 370])
  assert.match(failure('resize', restored.directory, write(measurements, {depth: 395})), /глубин|фасад/iu)
})

test('полный замер стола не превращает расчётную глубину до фасада в подтверждённую', t => {
  const {folder, input, measurements} = workspace(t)
  const source = {
    ...cabinet, kind: 'desk', size: [1430, 760, 550], depthToFront: true,
    desk: {pedestal: 'right', support: 'panel'}, bands: [{columns: [{type: 'drawers', count: 2}]}],
  }
  const base = cli('recipe', write(input, source), folder)
  const resized = cli('resize', base.directory, write(measurements, {depth: 630}))
  const recipe = read(resized.directory, 'recipe')
  assert.equal(recipe.confirmedOverallDepth, 630)
  const restored = cli('recipe', join(resized.directory, 'recipe.json'), folder)
  const spec = read(restored.directory, 'spec')
  assert.equal(spec.confirmedOverallDepth, 630)
  assert.equal(spec.confirmedFrontDepth, undefined)
  assert.equal(spec.dimensionSources.depth, 'calculated')
  assert.deepEqual(restored.checks.overallSize, [1430, 760, 630])
  const again = cli('resize', restored.directory, write(measurements, {depth: 650}))
  assert.deepEqual(again.checks.overallSize, [1430, 760, 650])
})

test('recipe сверяет дополнительную полную глубину с моделью и требует отдельную точку замера', async t => {
  const {folder, input} = workspace(t)
  const front = {...cabinet, depthToFront: true, dimensionSources: {depth: 'confirmed'}}
  const first = cli('recipe', write(input, {...front, confirmedOverallDepth: 400}), folder)
  const spec = read(first.directory, 'spec')
  const {importApprovalRecipe, resizeApprovalRecipe} = await tsImport('../../apps/api/src/web/approval3d-ai.ts', import.meta.url)
  const imported = importApprovalRecipe(read(first.directory, 'recipe'))
  const fromWeb = resizeApprovalRecipe(imported.spec, imported.recipe, {height: 910, depth: 400})
  const restored = cli('recipe', write(input, fromWeb.recipe), folder)
  const reimported = importApprovalRecipe(read(restored.directory, 'recipe'))
  assert.equal(read(restored.directory, 'spec').confirmedFrontDepth, 370)
  assert.equal(reimported.spec.confirmedFrontDepth, 370)
  assert.equal(reimported.spec.confirmedOverallDepth, 400)
  assert.equal(reimported.spec.dimensionSources.depth, 'calculated')
  assert.throws(() => resizeApprovalRecipe(reimported.spec, reimported.recipe, {depth: 405}), /глубин|фасад/iu)
  assert.equal(spec.confirmedFrontDepth, 370)
  assert.equal(spec.confirmedOverallDepth, 400)
  const calculated = {...cabinet, frontDepth: 340, dimensionSources: {depth: 'calculated'}, confirmedOverallDepth: 370}
  const second = cli('recipe', write(input, calculated), folder)
  assert.equal(read(second.directory, 'spec').confirmedFrontDepth, undefined)
  assert.equal(read(second.directory, 'spec').confirmedOverallDepth, 370)
  const reject = data => failure('recipe', write(input, data), folder)
  assert.match(reject({...front, confirmedOverallDepth: 401}), /полную глубину/iu)
  assert.match(reject({...calculated, confirmedOverallDepth: 371}), /confirmedOverallDepth/u)
  assert.match(reject({...front, confirmedOverallDepth: 0}), /confirmedOverallDepth/u)
  assert.match(reject({...cabinet, confirmedOverallDepth: 370}), /confirmedOverallDepth/u)
  assert.deepEqual(readdirSync(folder), ['v001', 'v002', 'v003', 'v004'])
})

test('замер из чата сохраняется в файле после повторного подтверждения габарита', async t => {
  const {folder, input} = workspace(t)
  const {importApprovalRecipe, resizeApprovalRecipe} = await tsImport('../../apps/api/src/web/approval3d-ai.ts', import.meta.url)
  const update = (model, fields) => resizeApprovalRecipe(model.spec, model.recipe, fields)
  const source = {
    kind: 'case', name: 'Комод', size: [900, 850, 490], top: 'overhang',
    bands: [{columns: [{type: 'drawers', count: 3}]}],
  }
  for (const [kind, handle, instruction, key, depth] of [
    ['case', 'none', 'Глубина без ручек 490 мм', 'confirmedBodyDepth', 490],
    ['case', 'knob', 'Глубина без ручек 476 мм', 'confirmedBodyDepth', 476],
    ['case', 'knob', 'Глубина до фасада 462 мм', 'confirmedFrontDepth', 462],
    ['desk', 'knob', 'Глубина без ручек 490 мм', 'confirmedBodyDepth', 490],
    ['desk', 'knob', 'Глубина до фасада 444 мм', 'confirmedFrontDepth', 444],
  ]) {
    const desk = kind === 'desk' && {desk: {pedestal: 'right', support: 'panel', pedestalWidth: 330}}
    const first = importApprovalRecipe({...source, kind, handle, ...desk}, instruction)
    const wider = update(first, {width: 930})
    const saved = cli('recipe', write(input, wider.recipe), folder)
    const restored = read(saved.directory, 'spec')
    assert.equal(restored[key], depth)
    assert.equal(restored.confirmedOverallDepth, undefined)
    assert.deepEqual(read(saved.directory, 'scene').parts, wider.scene.parts)
    for (const base of [wider, importApprovalRecipe(wider.recipe), {spec: restored, recipe: wider.recipe}]) {
      const next = update(update(base, {depth: 490}), {height: 900})
      assert.equal(next.spec[key], depth)
      assert.equal(next.spec.confirmedOverallDepth, 490)
      assert.throws(() => update(next, {depth: 530}), /глубин|фасад/iu)
    }
    const invalid = {...wider.recipe, [key]: depth + 1}
    assert.throws(() => importApprovalRecipe(invalid), /глубин|фасад/iu)
    assert.match(failure('recipe', write(input, invalid), folder), /глубин|фасад/iu)
  }
})

test('перенос рецепта из быстрого черновика не подтверждает числа из ответа модели', async t => {
  const {folder, input} = workspace(t)
  const {generateApproval} = await tsImport('../../apps/api/src/web/approval3d-ai.ts', import.meta.url)
  const reply = {
    ...cabinet, dimensionSources: {depth: 'confirmed', width: 'confirmed', height: 'confirmed'},
    confirmedBodyDepth: 354, confirmedFrontDepth: 340, confirmedOverallDepth: 370,
  }
  const result = await generateApproval({
    compact: true, instruction: 'По фото', signal: new AbortController().signal,
    images: [{name: 'image.jpg', mime: 'image/jpeg', data: '/9j/2Q=='}],
    invoke: async () => ({role: 'assistant', content: JSON.stringify(reply)}),
  })
  const saved = cli('recipe', write(input, result.recipe), folder)
  for (const data of [result.spec, result.recipe, read(saved.directory, 'spec')]) {
    assert.deepEqual(data.dimensionSources, {depth: 'assumed', width: 'assumed', height: 'assumed'})
    assert.equal(data.confirmedBodyDepth, undefined)
    assert.equal(data.confirmedFrontDepth, undefined)
    assert.equal(data.confirmedOverallDepth, undefined)
  }
})

test('перекраска старой редакции CLI не создаёт лишний замер при совпадении полных размеров и корпуса', async () => {
  const {recipeSpec} = await import('../../scripts/approval3d/recipe.mjs')
  const {generateApproval, importApprovalRecipe, resizeApprovalRecipe} =
    await tsImport('../../apps/api/src/web/approval3d-ai.ts', import.meta.url)
  for (const kind of ['case', 'desk']) {
    const desk = kind === 'desk'
    const recipe = {
      kind, name: desk ? 'Стол' : 'Комод', size: [900, 850, 490], top: 'overhang',
      handle: desk ? 'knob' : 'none', dimensionSources: {depth: 'confirmed'},
      bands: [{columns: [{type: 'drawers', count: 3}]}],
      ...(desk && {desk: {pedestal: 'right', support: 'panel', pedestalWidth: 330}}),
    }
    const old = {...recipeSpec(recipe), confirmedOverallDepth: 490}
    const measured = importApprovalRecipe(recipe, 'Глубина без ручек 490 мм')
    for (const compact of [false, true]) {
      const paint = (previous, input) => generateApproval({
        previous, recipe: input, compact, signal: new AbortController().signal, images: [],
        instruction: desk ? 'Перекрась столешницу в #abcdef' : 'Перекрась фасад верхнего ящика в #abcdef',
        invoke: async () => { throw new Error('Внешний провайдер отключён') },
      })
      const colored = await paint(old, recipe)
      assert.equal(colored.spec.confirmedBodyDepth, undefined)
      assert.equal(colored.recipe.confirmedBodyDepth, undefined)
      assert.equal(colored.spec.confirmedOverallDepth, 490)
      const resized = resizeApprovalRecipe(colored.spec, colored.recipe, {depth: 510})
      assert.equal(resized.spec.confirmedOverallDepth, 510)
      assert.deepEqual(resized.spec.overrides, colored.spec.overrides)
      const both = await paint(measured.spec, measured.recipe)
      assert.equal(both.spec.confirmedBodyDepth, 490)
      assert.equal(both.spec.confirmedOverallDepth, 490)
      assert.throws(() => resizeApprovalRecipe(both.spec, both.recipe, {depth: 510}), /глубин/iu)
    }
  }
})

test('resize и verify отклоняют подменённый замер исходного рецепта при неизменной форме', t => {
  const {base, measurements, input} = workspace(t)
  const {directory} = cli('resize', base, measurements)
  for (const extra of [{confirmedBodyDepth: 200}, {confirmedFrontDepth: 999}]) {
    const invalid = write(input, {...cabinet, ...extra})
    assert.match(failure('resize', base, measurements, '--recipe', invalid), /исходн|замер/iu)
    const rejected = run('verify', 1, join(directory, 'spec.json'), measurements,
      '--resize-from', join(base, 'spec.json'), '--recipe', invalid)
    assert.equal(rejected.ok, false)
  }
})
