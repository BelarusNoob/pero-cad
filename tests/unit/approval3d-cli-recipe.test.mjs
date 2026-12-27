import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const cabinet = {
  name: 'Шкафчик для нот', kind: 'case', size: [720, 880, 370],
  dimensionSources: {width: 'confirmed', depth: 'confirmed'},
  bands: [{columns: [{type: 'pair', count: 1}]}],
  handle: 'bar', wood: ['front'], colors: {front: '#a67856'}
}
const json = (directory, file) => JSON.parse(readFileSync(join(directory, file + '.json'), 'utf8'))

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pero-recipe-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const file = join(dir, 'вход.json'), project = join(dir, 'Проект')
  function run(args, status = 0) {
    const {status: code, stdout, stderr} = spawnSync(process.execPath,
      ['--import', 'tsx', 'scripts/approval3d/cli.mjs', ...args], {cwd, encoding: 'utf8'})
    assert.equal(code, status, stderr || stdout)
    if (!status) return JSON.parse(stdout)
    assert.equal(stdout, '')
    return JSON.parse(stderr).error
  }
  function recipe(input, options = [], status = 0) {
    writeFileSync(file, '\uFEFF' + JSON.stringify(input) + '\r\n')
    return run(['recipe', file, project, ...options], status)
  }
  return {file, project, run, recipe}
}

test('recipe сохраняет исходник и проверенные габариты, build продолжает ту же историю', t => {
  const {file, project, recipe, run} = workspace(t)
  const source = join(project, '..', 'эскиз.png')
  writeFileSync(source, 'abc')
  const first = recipe(cabinet, ['--source', source, '--note', 'По эскизу'])
  assert.deepEqual(readFileSync(join(first.directory, 'recipe.json')), readFileSync(file))
  assert.equal(first.checks.ok, true)
  assert.deepEqual(first.checks.overallSize, cabinet.size)
  assert.deepEqual(first.checks.bodySize, [720, 880, 340])
  assert.deepEqual(json(first.directory, 'checks'), first.checks)
  assert.match(readFileSync(first.html, 'utf8'), /^<!doctype html>/i)
  const spec = json(first.directory, 'spec')
  assert.deepEqual(spec.size, first.checks.bodySize)
  assert.equal(spec.confirmedOverallDepth, 370)
  assert.equal(spec.confirmedFrontDepth, undefined)
  assert.equal(spec.dimensionSources.depth, 'calculated')
  const scene = json(first.directory, 'scene')
  assert.equal(scene.motions.length, 2)
  const next = recipe({...cabinet, colors: {front: '#734320'}})
  assert.deepEqual(next.changes.changed, scene.parts.filter(p => p.material === 'front').map(p => p.id))
  assert.equal(json(next.directory, 'scene').materials.front.texture, 'wood')
  assert.equal(json(next.directory, 'spec').materials.front.color, '#734320')
  assert.deepEqual(readFileSync(join(next.directory, 'recipe.json')), readFileSync(file))
  const third = run(['build', join(next.directory, 'spec.json'), project, '--note', 'Повтор'])
  assert.deepEqual(json(third.directory, 'scene'), json(next.directory, 'scene'))
  assert.deepEqual(third.checks, next.checks)
  assert.equal(existsSync(join(third.directory, 'recipe.json')), false)
  assert.deepEqual(json(first.directory, 'spec'), spec)
  const {revisions} = run(['history', project])
  assert.deepEqual(revisions.map(r => [r.version, r.note]), [['v001', 'По эскизу'], ['v002', ''], ['v003', 'Повтор']])
  assert.equal(revisions[2].sources[0].name, 'эскиз.png')
  assert.deepEqual(revisions[0].sources, revisions[2].sources)
})

test('замеры корпуса и фасада со свесом не становятся подтверждёнными полными габаритами', t => {
  const {recipe} = workspace(t)
  for (const [options, body, overall, front, origin] of [
    [{depthToBody: true}, 370, 386, undefined, 'confirmed'],
    [{depthToFront: true}, 384, 400, 370, 'calculated'],
    [{depthToBody: true, frontDepth: 350}, 370, 380, 350, 'confirmed'],
    [{dimensionSources: {}}, 354, 370, undefined, 'assumed']
  ]) {
    const {directory, checks} = recipe({...cabinet, top: 'overhang', frame: true, ...options})
    const spec = json(directory, 'spec')
    assert.deepEqual(checks.bodySize, [720, 880, body])
    assert.deepEqual(checks.overallSize, [720, 880, overall])
    assert.equal(spec.confirmedOverallDepth, undefined)
    assert.equal(spec.confirmedFrontDepth, front)
    assert.equal(json(directory, 'scene').dimensionSources.depth, origin)
  }
})

test('при успешном inspect сверяются все исходные оси и плоскость фасада', async () => {
  const {checkSizes, toSpec} = await tsImport('../../scripts/approval3d/cli-recipe.mjs', import.meta.url)
  const scene = compile(toSpec(cabinet))
  const checks = inspect(scene)
  assert.equal(checks.ok, true)
  for (const [index, label] of [/ширину/, /высоту/, /с ручками/].entries()) {
    const size = [...cabinet.size]
    size[index] += 1
    assert.throws(() => checkSizes({...cabinet, size}, scene, checks), label)
  }
  assert.throws(() => checkSizes({...cabinet, depthToBody: true}, scene, checks), /без ручек/)
  assert.throws(() => checkSizes({...cabinet, depthToFront: true}, scene, checks), /до фасада/)
})

test('recipe отклоняет опечатки, пропуски и несовместимые размеры до записи редакции', t => {
  const {project, recipe} = workspace(t)
  recipe(cabinet)
  for (const [patch, message] of [
    [{kind: undefined}, /kind/], [{bands: undefined}, /bands/],
    [{bands: [{columns: [{type: 'left', widht: 1}]}]}, /columns.0.widht/],
    [{size: [720, 880, 0]}, /size.2/], [{size: [720, 880]}, /size/],
    [{depthToBody: true, depthToFront: true}, /depthToBody/],
    [{frontDepth: 365}, /глубин/iu],
    [{name: 'я'.repeat(4097)}, /spec.json/]
  ]) assert.match(recipe({...cabinet, ...patch}, [], 1), message)
  assert.match(recipe(cabinet, ['--note'], 1), /--note/)
  assert.match(recipe(cabinet, ['--other', '1'], 1), /--other/)
  assert.deepEqual(readdirSync(project), ['v001'])
})
