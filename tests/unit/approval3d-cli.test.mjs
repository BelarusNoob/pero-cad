import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const cli = ['--import', 'tsx', 'scripts/approval3d/cli.mjs']
function invoke(args) {
  return spawnSync(process.execPath, [...cli, ...args], { cwd, encoding: 'utf8' })
}

function run(...args) {
  const result = invoke(args)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function failure(...args) {
  const result = invoke(args)
  assert.equal(result.status, 1, result.stdout)
  assert.equal(result.stdout, '')
  return JSON.parse(result.stderr).error
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pero-approval-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('поиск ранжирует B3D по габаритам, выдаёт разные образцы и описывает наполнение по панелям', t => {
  const path = join(workspace(t), 'индекс PERO.json')
  const card = (id, width, extra = {}) => ({
    id, pattern: id, source: id, family: 'Шкаф', scope: 'assembly', kind: 'b3d',
    width, height: 1900, depth: 520, tags: ['Полка', 'Ящик'], materials: ['ЛДСП'],
    boxes: ['Боковина', 'Полка', 'Полка', 'Задняя стенка'].map((role, i) => ({
      role, thickness: i === 3 ? 4 : 16, stock: 'ЛДСП'
    })),
    completed: true, examples: 1, coverage: 'panels', ...extra
  })
  const cards = [
    card('far', 850), card('skp', 600, {kind: 'skp'}), card('perfect', 600),
    card('copy', 602, {pattern: 'perfect'}), card('node', 610, {source: 'perfect'}),
    card('similar', 620), card('other', 600, {family: 'Комод'})
  ]
  writeFileSync(path, JSON.stringify({version: 1, cards}))
  const {matches, hint} = run('search', path, 'шкаф', '600', '1900', '520')
  assert.deepEqual(matches.map(m => m.id), ['perfect', 'similar', 'far'])
  const first = matches[0]
  assert.deepEqual(first.size, [600, 1900, 520])
  assert.equal(first.parts, 4)
  assert.deepEqual(first.thickness, {4: 1, 16: 3})
  assert.equal(first.roles['Полка'], 2)
  assert.ok(first.features.includes('Ящик'))
  assert.match(hint, /Полка/iu)
})

test('поиск ограничен выбранным индексом v1, неизвестный формат и неполные размеры отклоняются', t => {
  const file = join(workspace(t), 'index.json')
  assert.match(failure('search', file, 'шкаф'), /index.json/)
  writeFileSync(file, JSON.stringify({version: 2, cards: []}))
  assert.match(failure('search', file, 'шкаф'), /индекс/iu)
  writeFileSync(file, '\uFEFF' + JSON.stringify({version: 1, cards: []}))
  assert.deepEqual(run('search', file, 'шкаф').matches, [])
  assert.match(failure('search', file, 'шкаф', '600'), /размер/iu)
  assert.match(failure('search', file, 'шкаф', '600', '720', '0'), /размер/iu)
  assert.match(failure('search', file, ' '), /запрос/iu)
})

const cabinet = {
  name: 'Шкаф', size: [600, 720, 400],
  cabinets: [{id: 'cab', front: 'white', sections: [{rows: [{kind: 'door', shelves: 1}]}]}]
}
const json = (directory, name) => JSON.parse(readFileSync(join(directory, name), 'utf8'))

test('первая редакция хранит описание, результат проверки и источники отдельно от автономной сцены', t => {
  const dir = workspace(t)
  const spec = join(dir, 'вход.json')
  const project = join(dir, 'Новый проект')
  const source = join(dir, 'личный снимок.png')
  const sketch = join(dir, 'схема.jpg')
  writeFileSync(spec, JSON.stringify(cabinet))
  writeFileSync(source, 'секретные данные снимка')
  writeFileSync(sketch, 'abc')
  const result = run('build', spec, project, '--source', source, '--source', sketch, '--note', 'Внутренняя заметка')
  const revision = join(project, 'v001')
  assert.equal(result.version, 'v001')
  assert.equal(result.directory, revision)
  assert.equal(result.html, join(revision, 'index.html'))
  assert.deepEqual(json(revision, 'spec.json'), cabinet)
  assert.equal(result.checks.ok, true)
  assert.deepEqual(json(revision, 'checks.json'), result.checks)
  const scene = json(revision, 'scene.json')
  assert.equal(scene.motions.length, 1)
  assert.deepEqual(json(revision, 'changes.json').added.sort(), scene.parts.map(p => p.id).sort())
  const meta = json(revision, 'metadata.json')
  assert.equal(meta.note, 'Внутренняя заметка')
  assert.equal(meta.sources.length, 2)
  assert.equal(meta.sources[1].sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  const html = readFileSync(result.html, 'utf8')
  assert.match(html, /^<!doctype html>/i)
  assert.doesNotMatch(html, /личный снимок|секретные данные снимка|Внутренняя заметка|ba7816bf8f01cfea/)
  assert.ok(html.includes('cab.s1.r1.face'))
})

test('пересечения деталей и исполняемый текст вместо JSON останавливают сборку до сохранения', t => {
  const dir = workspace(t)
  const spec = join(dir, 'input.json')
  const project = join(dir, 'Результат')
  const panel = {name: 'Щит', size: [400, 18, 200], min: [0, 0, 0], material: 'oak'}
  writeFileSync(spec, JSON.stringify({
    name: 'Проба', size: panel.size, parts: [{...panel, id: 'one'}, {...panel, id: 'two'}]
  }))
  assert.match(failure('build', spec, project), /one.*two/)
  writeFileSync(spec, 'export default ' + JSON.stringify(cabinet))
  assert.match(failure('build', spec, project), /JSON/)
  assert.equal(existsSync(project), false)
})

test('правка одного фасада сохраняет исходную редакцию, движения, происхождение и все остальные детали', t => {
  const dir = workspace(t)
  const file = join(dir, 'Шкаф.json')
  const source = join(dir, 'фото.jpg')
  const project = join(dir, 'проект')
  writeFileSync(source, 'фото')
  writeFileSync(file, JSON.stringify(cabinet))
  const first = run('build', file, project, '--source', source, '--note', 'Первый вид')
  const html = readFileSync(first.html, 'utf8')
  const before = json(first.directory, 'scene.json')
  const id = 'cab.s1.r1.face'
  const spec = json(first.directory, 'spec.json')
  spec.overrides = {[id]: {material: 'walnut'}}
  writeFileSync(file, JSON.stringify(spec))
  const next = run('build', file, project, '--note', 'Только створка в орехе')
  assert.equal(next.version, 'v002')
  assert.deepEqual(next.changes.added, [])
  assert.deepEqual(next.changes.removed, [])
  assert.deepEqual(next.changes.changed, [id])
  assert.deepEqual(next.changes.materials, [{id, from: 'white', to: 'walnut'}])
  assert.deepEqual(json(next.directory, 'changes.json'), next.changes)
  assert.equal(readFileSync(first.html, 'utf8'), html)
  assert.deepEqual(json(first.directory, 'spec.json'), cabinet)
  assert.deepEqual(json(first.directory, 'scene.json'), before)
  before.parts.find(p => p.id === id).material = 'walnut'
  assert.deepEqual(json(next.directory, 'scene.json'), before)
  assert.deepEqual(json(next.directory, 'metadata.json').sources, json(first.directory, 'metadata.json').sources)
})

test('история перечисляет успешные редакции, заметки и пути для повторного открытия', t => {
  const dir = workspace(t)
  const file = join(dir, 'input.json')
  const project = join(dir, 'Согласование')
  writeFileSync(file, JSON.stringify(cabinet))
  const first = run('build', file, project, '--note', 'Первый вид')
  writeFileSync(file, JSON.stringify({...cabinet, size: [800, 720, 400]}))
  const second = run('build', file, project, '--note', 'Ширина 800 мм')
  const {revisions} = run('history', project)
  assert.deepEqual(revisions.map(r => [r.version, r.previous, r.note, r.html]), [
    ['v001', null, 'Первый вид', first.html],
    ['v002', 'v001', 'Ширина 800 мм', second.html]
  ])
  assert.ok(second.changes.changed.includes('cab.right'))
  assert.deepEqual(second.changes.materials, [])
})

test('при одновременных сборках в истории видны только полные редакции, каждая со своей заметкой', async t => {
  const dir = workspace(t)
  const file = join(dir, 'input.json')
  const project = join(dir, 'Проект')
  mkdirSync(project)
  writeFileSync(file, JSON.stringify(cabinet))
  const incomplete = []
  const watcher = watch(project, (_, name) => {
    if (/^v\d+$/.test(name) && !existsSync(join(project, name, 'index.html'))) incomplete.push(name)
  })
  const notes = ['Сборка А', 'Сборка Б']
  const runs = await Promise.allSettled(notes.map(note =>
    promisify(execFile)(process.execPath, [...cli, 'build', file, project, '--note', note], {cwd})))
  watcher.close()
  assert.deepEqual(incomplete, [])
  const versions = []
  for (const [i, result] of runs.entries()) {
    if (result.status === 'rejected') {
      assert.match(JSON.parse(result.reason.stderr).error, /друг.*процесс/iu)
    } else {
      const {directory, version} = JSON.parse(result.value.stdout)
      assert.equal(json(directory, 'metadata.json').note, notes[i])
      assert.ok(existsSync(join(directory, 'index.html')))
      versions.push(version)
    }
  }
  assert.ok(versions.length > 0)
  assert.deepEqual(readdirSync(project).sort(), versions.sort())
})

test('ведомость различает перекраску того же декора, правку угла открытия и удаление полки', t => {
  const dir = workspace(t)
  const file = join(dir, 'input.json')
  const project = join(dir, 'Результат')
  const spec = structuredClone(cabinet)
  spec.materials = {white: {texture: 'plain', color: '#ffffff'}}
  writeFileSync(file, JSON.stringify(spec))
  run('build', file, project)
  spec.materials.white.color = '#efefef'
  spec.cabinets[0].sections[0].rows = [{kind: 'door', angle: 1}]
  writeFileSync(file, JSON.stringify(spec))
  const {changes} = run('build', file, project)
  assert.deepEqual(changes.removed, ['cab.s1.r1.shelf1'])
  assert.deepEqual(changes.changed, ['cab.s1.r1.face'])
  assert.deepEqual(changes.materials, [{id: 'cab.s1.r1.face', from: 'white', to: 'white'}])
  assert.equal(changes.palette.white.from.color, '#ffffff')
  assert.equal(changes.palette.white.to.color, '#efefef')
  assert.deepEqual(changes.motions.changed, ['cab.s1.r1'])
})

test('сборка требует значения параметров и не продолжает постороннюю историю', t => {
  const dir = workspace(t)
  const file = join(dir, 'input.json')
  const project = join(dir, 'Результат')
  writeFileSync(file, JSON.stringify(cabinet))
  assert.match(failure('build', file, project, '--note'), /--note/)
  assert.equal(existsSync(project), false)
  const foreign = join(project, 'v001')
  mkdirSync(foreign, {recursive: true})
  writeFileSync(join(foreign, 'metadata.json'), '{}')
  writeFileSync(join(foreign, 'scene.json'), '{"parts":[]}')
  assert.match(failure('build', file, project), /редакц/iu)
  assert.deepEqual(readdirSync(project), ['v001'])
})
