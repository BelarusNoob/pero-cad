import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { compile } from '../../scripts/approval3d/geometry.mjs'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const exporter = process.env.BAZIS_B3D_EXPORTER ?? join(cwd, 'crates/b3d-export/target/release',
  process.platform === 'win32' ? 'pero-b3d-export.exe' : 'pero-b3d-export')
const rust = {skip: !process.env.BAZIS_B3D_EXPORTER && !existsSync(exporter) && 'Требуется собранный экспортёр B3D'}
const edge = (part, edge) => ({part, edge})
const bottom = {seam: ['lower', 'middle']}
const top = {seam: ['middle', 'upper']}
const span = (id, label, from, to, mm) => ({id, label, from, to, axis: 'y', mm, source: 'drawing'})
const chain = [
  span('first', 'До нижнего шва', edge('lower', 'min'), bottom, 99),
  span('second', 'Между швами', bottom, top, 100),
  span('third', 'После верхнего шва', top, edge('upper', 'max'), 99),
]
const clearance = span('gap', 'Просвет', edge('lower', 'max'), edge('middle', 'min'), 2)
const model = {
  name: 'Три панели', size: [400, 298, 18],
  parts: ['lower', 'middle', 'upper'].map((id, i) =>
    ({id, name: 'Панель', center: [200, 49 + i * 100, 9], size: [400, 98, 18], material: 'oak'})),
}
const controlled = {...model, controlDimensions: chain}
const read = path => JSON.parse(readFileSync(path, 'utf8'))
function write(path, data) {
  writeFileSync(path, JSON.stringify(data))
  return path
}
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pero-controls-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  return {dir, project: join(dir, 'Модель'), input: value => write(join(dir, 'новая.json'), value),
    requirements: value => write(join(dir, 'замеры.json'), value)}
}
function run(script, code, ...args) {
  const {status, stderr, stdout} = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/' + script + '.mjs', ...args],
    {cwd, encoding: 'utf8', env: {...process.env, BAZIS_B3D_EXPORTER: exporter}, timeout: 30000})
  assert.equal(status, code, stderr || stdout.slice(0, 500))
  return JSON.parse(stdout || stderr)
}

test('build и verify различают высоту между швами и полотно при том же габарите', t => {
  const {project, input, requirements} = workspace(t)
  const {directory, checks} = run('cli', 0, 'build', input(controlled), project)
  const measured = checks.controlDimensions
  assert.deepEqual(measured.map(m => [m.actualMm, m.deltaMm, m.start[1], m.end[1]]),
    [[99, 0, 0, 99], [100, 0, 99, 199], [99, 0, 199, 298]])
  assert.deepEqual(read(join(directory, 'checks.json')).controlDimensions, measured)
  const spec = join(directory, 'spec.json')
  const task = requirements({})
  assert.deepEqual(run('verify', 0, spec, task).controlDimensions, measured)
  assert.equal('controlDimensions' in run('verify', 0, input(model), task), false)
  const lost = run('verify', 1, input(model), task, spec, 'Ширина 400 мм')
  assert.match(lost.error, /размер|замер/iu)
  const wrong = {...model, controlDimensions: [{...chain[1], mm: 104}]}
  assert.match(run('cli', 1, 'build', input(wrong), project).error, /104.*100|100.*104/u)
  assert.deepEqual(readdirSync(project), ['v001'])
})

test('новая локальная редакция сохраняет каждый замер и допускает уточнение другими отрезками', t => {
  const {project, input} = workspace(t)
  const {directory} = run('cli', 0, 'build', input(controlled), project)
  for (const candidate of [model, {...model, controlDimensions: [...chain.slice(1), {...chain[0], source: 'confirmed'}]}])
    assert.match(run('cli', 1, 'build', input(candidate), project).error, /размер|замер/iu)
  assert.deepEqual(readdirSync(project), ['v001'])
  const reordered = [clearance, ...chain.toReversed()]
  run('cli', 0, 'build', input({...model, controlDimensions: reordered}), project)
  assert.deepEqual(read(join(directory, 'scene.json')).controlDimensions, chain)
  assert.deepEqual(read(join(project, 'v002', 'scene.json')).controlDimensions, reordered)
})

test('повреждённая исходная сцена не позволяет обойти проверку размеров', t => {
  const {project, input} = workspace(t)
  const {directory} = run('cli', 0, 'build', input(controlled), project)
  write(join(directory, 'scene.json'), null)
  assert.match(run('cli', 1, 'build', input(model), project).error, /размер|сцен/iu)
  assert.deepEqual(readdirSync(project), ['v001'])
})

test('resize проверяет замеры выбранного рецепта даже при наличии более новой редакции', t => {
  const {project, input, requirements} = workspace(t)
  const thickness = span('lid', 'Толщина крышки', edge('top', 'min'), edge('top', 'max'), 24)
  const width = {...span('width', 'Ширина крышки', edge('top', 'min'), edge('top', 'max'), 720), axis: 'x'}
  const recipe = {kind: 'case', name: 'Шкаф', size: [720, 880, 370], top: 'overhang',
    bands: [{columns: [{type: 'pair', count: 1}]}]}
  const first = run('cli', 0, 'recipe', input({...recipe, controlDimensions: [thickness]}), project).directory
  assert.match(run('cli', 1, 'recipe', input(recipe), project).error, /размер|замер/iu)
  const second = run('cli', 0, 'recipe', input({...recipe, controlDimensions: [width, thickness]}), project).directory
  const task = requirements({width: 860})
  assert.ok(run('cli', 1, 'resize', second, task).error)
  assert.deepEqual(readdirSync(project), ['v001', 'v002'])
  const resized = run('cli', 0, 'resize', first, task)
  assert.equal(resized.checks.controlDimensions[0].actualMm, 24)
  for (const name of ['spec', 'recipe', 'scene'])
    assert.deepEqual(read(join(resized.directory, name + '.json')).controlDimensions, [thickness])
  const verified = run('verify', 0, join(resized.directory, 'spec.json'), task,
    '--resize-from', join(first, 'spec.json'), '--recipe', join(first, 'recipe.json'))
  assert.deepEqual(verified.controlDimensions, resized.checks.controlDimensions)
  const saved = join(resized.directory, 'recipe.json')
  write(saved, {...read(saved), size: recipe.size})
  assert.match(run('cli', 1, 'build', join(resized.directory, 'spec.json'), project).error, /рецепт/iu)
})

test('CLI сверяет эскиз с выбранной редакцией и останавливается при потере замеров', rust, t => {
  const {dir, project, input} = workspace(t)
  const {directory, checks} = run('cli', 0, 'build', input(controlled), project)
  const file = join(dir, 'ЭСКИЗ-панели.b3d')
  const report = run('sketch', 0, directory, file)
  assert.deepEqual(report.controlDimensions, checks.controlDimensions)
  assert.equal(report.releaseAllowed, false)
  write(join(directory, 'scene.json'), compile(model))
  write(join(directory, 'spec.json'), model)
  const lost = join(dir, 'ЭСКИЗ-без-замеров.b3d')
  assert.match(run('sketch', 1, directory, lost).error, /размер|замер/iu)
  assert.equal(existsSync(lost), false)
  assert.ok(run('cli', 1, 'build', input(model), project).error)
})

test('обратная проверка измеряет просвет по B3D до округления и не включает подпись в файл', rust, async () => {
  const {exportApprovalSketch} = await tsImport('../../apps/api/src/web/approval3d-sketch.ts', import.meta.url)
  const {b3dExport} = await tsImport('../../apps/api/src/web/export.ts', import.meta.url)
  const save = b3dExport(exporter)
  const shifted = scene => {
    assert.doesNotMatch(JSON.stringify(scene), /controlDimensions|Просвет/u)
    scene.panels.find(part => part.id === 'middle').frame.origin[1] += 0.0000005
    return save(scene)
  }
  const plain = await exportApprovalSketch({spec: model, scene: compile(model)}, shifted)
  assert.equal('controlDimensions' in plain.report, false)
  const exportMeasured = (...controlDimensions) => {
    const spec = {...model, controlDimensions}
    return exportApprovalSketch({spec, scene: compile(spec)}, shifted)
  }
  const {report, bytes} = await exportMeasured(clearance)
  assert.ok(bytes.equals(plain.bytes))
  assert.ok(Math.abs(report.controlDimensions[0].actualMm - 2.0000005) < 1e-10)
  // В исходной модели отклонение 0,00099975 мм. В файле превышен допуск 0,001 мм.
  await assert.rejects(exportMeasured({...clearance, mm: 1.99900025}), {statusCode: 422, message: /1\.99900025.*2\.000000/})
  // Два допустимых по отдельности отклонения дают недопустимую сумму только в B3D.
  const panel = span('panel', 'Нижняя панель', edge('lower', 'min'), clearance.from, 97.9995)
  await assert.rejects(exportMeasured(panel, {...clearance, mm: 1.99950025}), {statusCode: 422, message: /цепочк/iu})
})
