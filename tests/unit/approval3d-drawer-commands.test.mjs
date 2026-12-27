import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { measureLayout } from '../../scripts/approval3d/geometry-layout.mjs'

const {checkApproval, checkImportedRevision, generateApproval} =
  await tsImport('../../apps/api/src/web/approval3d-ai.ts', import.meta.url)
const cwd = fileURLToPath(new URL('../../', import.meta.url))
const materials = {ash: {color: '#c6b598', texture: 'wood', roughness: 0.6}}
const tone = '#375982'
const column = 'В новой редакции перекрась только фасад второго снизу ящика тумбы в синий. Сохрани фактуру и ручки.'
const horizontal = 'Измени только цвет правого подстольного фасада в ' + tone
const second = 'c.s1.r2.face'
const right = 'a.s1.r1.face'

function drawers(id, x, y, width, height, count = 1) {
  return {id, origin: [x, y, 0], size: [width, height, 540], front: 'ash', handle: 'knob',
    sections: [{rows: [{kind: 'drawer', count}]}]}
}

function desk(beside = false) {
  const start = beside ? 380 : 0
  return checkApproval({
    name: 'Стол для рисования', size: [start + 1120, 780, 540],
    materials, dimensionSources: {depth: 'confirmed'}, confirmedBodyDepth: 540,
    parts: [{id: 'board', name: 'Рабочая столешница', material: 'oak', min: [start, 750, 0], size: [1120, 30, 540]}],
    cabinets: [
      drawers('a', start + 480, 580, 640, 170),
      beside ? drawers('c', 0, 0, 380, 710, 3) : drawers('c', 740, 0, 380, 580, 4),
      drawers('b', start, 580, 480, 170),
    ],
    controlDimensions: [{id: 'slab', label: 'Толщина столешницы', axis: 'y', mm: 30, source: 'confirmed',
      from: {part: 'board', edge: 'min'}, to: {part: 'board', edge: 'max'}}],
  }).spec
}

function paint(base, id, key = 'blue') {
  return {...base, materials: {...base.materials, [key]: {...base.materials.ash, color: tone}},
    overrides: {[id]: {material: key}}}
}

test('verify сверяет вручную окрашенный ящик с порядком внутри тумбы', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pero-drawers-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const save = (name, value) => {
    const file = join(dir, name + '.json')
    writeFileSync(file, JSON.stringify(value))
    return file
  }
  const base = desk()
  const fields = save('fields', {drawerRows: [2, 1, 1, 1, 1], handles: 6})
  const source = save('source', base)
  for (const id of [second, 'c.s1.r3.face', right]) {
    const {status, stdout, stderr} = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/verify.mjs',
      save('candidate', paint(base, id)), fields, source, column], {cwd, encoding: 'utf8', timeout: 30000})
    assert.equal(status, id === second ? 0 : 1, stderr + stdout)
    const report = JSON.parse(stdout)
    assert.equal(report.ok, id === second, stdout)
    assert.deepEqual(report.changes, {added: 0, removed: 0, geometry: 0, finish: 1, motions: 0})
  }
})

for (const beside of [false, true]) {
  test('локальная перекраска подстольного фасада при тумбе ' + (beside ? 'сбоку' : 'внизу'), async () => {
    const previous = desk(beside)
    const original = structuredClone(previous)
    const result = await generateApproval({previous, instruction: horizontal, images: [], signal: new AbortController().signal,
      invoke: async () => assert.fail('Для точного кода цвета не нужен провайдер')})
    assert.deepEqual(previous, original)
    const expected = checkApproval(paint(original, right, result.spec.overrides[right].material))
    assert.deepEqual(result.spec, expected.spec)
    assert.deepEqual(result.scene, expected.scene)
    if (beside) assert.equal(measureLayout(result.scene).drawerRows, undefined)
  })
}

test('в отдельной тумбе прежняя команда с порядковым номером остаётся однозначной', () => {
  const base = {name: 'Тумба', size: [380, 660, 540], materials,
    cabinets: [drawers('c', 0, 0, 380, 660, 3)]}
  const model = checkApproval(paint(base, second))
  assert.deepEqual(checkImportedRevision(base, model, column), model)
})

test('ручной импорт требует однозначной группы и не разрешает незапрошенные изменения', () => {
  const base = desk()
  const extra = structuredClone(base)
  extra.cabinets.push(drawers('d', 0, 0, 380, 580, 4))
  const changed = paint(base, second)
  const reject = (source, candidate, text) => {
    const model = checkApproval(candidate)
    assert.throws(() => checkImportedRevision(source, model, text), {statusCode: 422}, text)
  }
  reject(base, changed, column.replace(' тумбы', ''))
  reject(extra, paint(extra, second), column)
  reject(base, {...changed, overrides: {...changed.overrides, [right]: {material: 'blue'}}}, column)
  delete changed.controlDimensions
  reject(base, changed, column)
})

test('порядок записи справа налево не скрывает разрыв подстолья или отсутствие столешницы', () => {
  const gap = desk()
  gap.cabinets.find(c => c.id === 'b').size[0] -= 140
  const shelf = desk()
  shelf.parts[0].name = 'Полка'
  for (const source of [gap, shelf]) {
    const model = checkApproval(paint(source, right))
    assert.throws(() => checkImportedRevision(source, model, horizontal), {statusCode: 422})
  }
})
