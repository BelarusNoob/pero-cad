import test from 'node:test'
import assert from 'node:assert/strict'
import {compile} from '../../scripts/approval3d/geometry.mjs'
import {measureLayout} from '../../scripts/approval3d/geometry-layout.mjs'
import {recipeSpec} from '../../scripts/approval3d/recipe.mjs'

const drawers = {type: 'drawers'}
const band = (...columns) => ({columns})
const product = (...bands) => ({name: 'Стенд', size: [1480, 900, 500], kind: 'case', bands})
const recipe = (...bands) => compile(recipeSpec(product(...bands)))
const cabinet = (...sections) => compile({name: 'Корпус', size: [1480, 900, 500],
  cabinets: [{id: 'series.1', sections: sections.map(rows => ({rows}))}]})
const fronts = scene => scene.parts.filter(p => p.id.endsWith('.face'))

test('Порядок фасадов определяют высоты в закрытой модели, названия и порядок деталей не влияют', () => {
  const scene = recipe(band(drawers, drawers, drawers),
    band(...Array(2).fill({...drawers, count: 2, handle: 'knob', handleCount: 2})))
  scene.parts.reverse()
  scene.motions.reverse()
  scene.parts.forEach(p => { p.name = 'Полка' })
  const before = structuredClone(scene)
  assert.deepEqual(measureLayout(scene), {drawerRows: [3, 2, 2], doorRows: [], handles: 8, openCells: 0, openColumns: []})
  assert.deepEqual(scene, before)
  assert.deepEqual(measureLayout(recipe(band({...drawers, count: 7}))).drawerRows, Array(7).fill(1))
})

test('По обеим сторонам стола проверяем ряды тумбы в её системе координат', () => {
  for (const pedestal of ['left', 'right']) {
    const scene = compile(recipeSpec({...product(band(drawers, drawers, {type: 'open'}, {type: 'pair', weight: 2})),
      size: [1650, 770, 1420], kind: 'desk', handle: 'bar', desk: {pedestal, perpendicular: true, support: 'panel'}}))
    assert.deepEqual(measureLayout(scene), {drawerRows: [2], doorRows: [2], handles: 4, openCells: 1, openColumns: [1]})
  }
})

test('Для ряда должны совпасть центр и обе границы по высоте. Допуск действует на весь ряд', () => {
  const scene = recipe(band(drawers, drawers, drawers))
  const [, middle, right] = fronts(scene)
  middle.center[1] += 0.06
  right.center[1] += 0.1
  assert.deepEqual(measureLayout(scene).drawerRows, [3])
  right.center[1] += 1e-11
  assert.ok(!('drawerRows' in measureLayout(scene)))
  right.center[1] += 0.0001
  assert.ok(!('drawerRows' in measureLayout(scene)))
  right.center[1] -= 0.1001
  right.size[1] -= 3
  assert.ok(!('drawerRows' in measureLayout(scene)))
})

test('Разные уровни с перекрытием, совпадающие места по ширине, наклон и неопознанная деталь дают неизвестный результат', () => {
  const scene = recipe(band({type: 'pair'}))
  for (const patch of [{center: [1050, 700, 491]}, {center: [370, 438, 400]}, {rotation: [0.1, 0, 0]},
    {rotation: [0, Math.PI / 2, 0]}, {id: 'unknown'}]) {
    const changed = structuredClone(scene)
    Object.assign(fronts(changed)[1], patch)
    const result = measureLayout(changed)
    assert.ok(!('doorRows' in result))
    assert.deepEqual(result.drawerRows, [])
  }
  const uneven = recipe(band(drawers, {...drawers, count: 2}))
  assert.ok(!('drawerRows' in measureLayout(uneven)))
  const diagonal = recipe(band(drawers))
  diagonal.motions[0].delta[0] = 100
  assert.ok(!('drawerRows' in measureLayout(diagonal)))
})

test('Учитываем скобу и профиль по одному разу, кнопки по отдельности. Стойки и накладки входят в комплект', () => {
  const scene = recipe(band(...['bar', 'inset', 'edge', 'knob', 'none'].map(handle => ({...drawers, handle}))))
  assert.equal(measureLayout(scene).handles, 4)
  const explicit = recipe(band({...drawers, handle: 'knob', handleCount: 2}))
  for (const p of explicit.parts) p.id = p.id.replace('.second.handle', '.handle.second')
  assert.equal(measureLayout(explicit).handles, 2)
  const handle = explicit.parts.find(p => p.id.endsWith('.handle.second'))
  handle.motion = undefined
  assert.ok(!('handles' in measureLayout(explicit)))
  scene.parts.find(p => p.id.endsWith('.post1')).motion = scene.motions[1].id
  assert.ok(!('handles' in measureLayout(scene)))
})

test('Если осталась только стойка или неизвестная фурнитура, количество ручек не установлено', () => {
  const scene = recipe(band({...drawers, handle: 'knob'}))
  scene.parts = scene.parts.filter(p => !p.id.endsWith('.handle'))
  assert.ok(!('handles' in measureLayout(scene)))
  scene.parts.at(-1).id = 'knob-1'
  assert.ok(!('handles' in measureLayout(scene)))
})

test('Ячейки считаем по открытым проёмам, исключая полки за створками и глухими фасадами', () => {
  const scene = cabinet(
    [{kind: 'open', shelves: 1}, {kind: 'drawer', count: 2}, {kind: 'open'}],
    [{kind: 'panel', shelves: 2}, {kind: 'open', shelves: 2}],
    [{kind: 'door', hinge: 'pair', shelves: 4, handle: 'bar'}])
  assert.deepEqual(measureLayout(scene), {drawerRows: [1, 1], doorRows: [2], handles: 2, openCells: 6})
  const tiers = recipe(band({type: 'open', count: 2}, {type: 'panel', weight: 2}), band({type: 'open', count: 3}))
  assert.equal(measureLayout(tiers).openCells, 5)
  assert.ok(!('openColumns' in measureLayout(tiers)))
  tiers.parts.find(p => p.id.endsWith('shelf1')).size[0] -= 50
  assert.ok(!('openCells' in measureLayout(tiers)))
  assert.ok(!('openColumns' in measureLayout(tiers)))
})

test('Произвольная геометрия без корпуса и движений не доказывает наличие или отсутствие открытых ячеек', () => {
  const scene = compile({name: 'Стеллаж с шестью ячейками', size: [100, 40, 100],
    parts: [{id: 'custom', name: 'Шесть ячеек', size: [100, 40, 100], min: [0, 0, 0], material: 'oak'}]})
  assert.deepEqual(measureLayout(scene), {drawerRows: [], doorRows: [], handles: 0})
})

test('across разворачивает независимые секции с теми же весом и стилем до сборки, не меняя рецепт', () => {
  const column = {...drawers, count: 2, weight: 1.5, handle: 'knob', handleCount: 2, frame: true}
  const input = product(band({type: 'open'}, {...column, across: 3}))
  const before = structuredClone(input)
  const spec = recipeSpec(input)
  assert.deepEqual(input, before)
  assert.deepEqual(spec, recipeSpec(product(band({type: 'open'}, column, column, column))))
  assert.deepEqual(measureLayout(compile(spec)), {drawerRows: [3, 3], doorRows: [], handles: 12, openCells: 1, openColumns: [1]})
})

test('Для across действуют ограничения секции, полосы и всего изделия', () => {
  for (const across of [0, 1.5, 33, '2']) assert.throws(() => recipeSpec(product(band({...drawers, across}))), /across/)
  assert.throws(() => recipeSpec(product(band(...Array(4).fill({type: 'open', across: 26})))), /100/)
  assert.throws(() => recipeSpec(product(band({...drawers, count: 3, across: 11}))), /32 движений/)
  assert.throws(() => recipeSpec(product(band({type: 'open', count: 20, across: 30}))), /512 деталей/)
})

test('Отдельная обвязка снаружи проёма не мешает замеру, щит перед проёмом нельзя скрыть именем опоры', () => {
  const scene = compile({name: 'Бюро', size: [980, 770, 480], cabinets: [
    {id: 'inside', size: [460, 680, 480], sections: [{rows: [{kind: 'open', shelves: 1}]}]}
  ], parts: [
    {id: 'cover.left', name: 'Верх', material: 'oak', size: [980, 90, 480], min: [0, 680, 0]},
    {id: 'extra', name: 'Опора', material: 'oak', size: [40, 680, 470], min: [940, 0, 0]}
  ]})
  assert.equal(measureLayout(scene).openCells, 2)
  scene.parts = scene.parts.filter(p => p.id.startsWith('inside.'))
  scene.parts.push({id: 'top', name: 'Крышка', material: 'oak', size: [456, 332, 18], center: [230, 170, 491]})
  assert.ok(!('openCells' in measureLayout(scene)))
  Object.assign(scene.parts.at(-1), {size: [424, 16, 440], center: [230, 230, 240]})
  assert.ok(!('openCells' in measureLayout(scene)))
})

test('Наружная перемычка закрывает промежуток между ящиками. Без неё непрерывность покрытия не установлена', () => {
  const scene = cabinet([{kind: 'drawer', count: 2}])
  const [bottom, top] = fronts(scene)
  for (const face of [bottom, top]) face.size[1] -= 40
  bottom.center[1] -= 20
  top.center[1] += 20
  assert.ok(!('openCells' in measureLayout(scene)))
  scene.parts.push({id: 'outer-rail', name: 'Перемычка', material: 'oak', size: [1480, 80, 14], center: [740, 450, 490]})
  assert.equal(measureLayout(scene).openCells, 0)
  scene.parts.at(-1).size[0] = 100
  assert.ok(!('openCells' in measureLayout(scene)))
})

test('Деталь боковой тумбы и прямой фасад принадлежат разным плоскостям', () => {
  const scene = recipe(band(drawers, {type: 'left'}))
  const [drawer] = fronts(scene)
  drawer.rotation = [0, Math.PI / 2, 0]
  scene.motions[0].delta = [150, 0, 0]
  assert.ok(!('drawerRows' in measureLayout(scene)))
  assert.ok(!('doorRows' in measureLayout(scene)))
})

test('При проверке соседних рядов учитывается верхняя кромка каждого фасада', () => {
  const scene = recipe(band(drawers), band(drawers, drawers))
  const [top, first, second] = fronts(scene)
  const boundary = top.center[1] - top.size[1] / 2
  first.size[1] = (boundary - first.center[1] - 0.01) * 2
  second.size[1] = first.size[1] + 0.08
  assert.ok(!('drawerRows' in measureLayout(scene)))
})

test('Повторные кнопки в одной точке и роль ручки у детали из чужой группы дают неизвестное число', () => {
  const scene = recipe(band({...drawers, handle: 'knob', handleCount: 2}, {...drawers, handle: 'knob'}))
  const [first, second] = scene.parts.filter(p => p.id.endsWith('.handle'))
  second.center = [...first.center]
  assert.ok(!('handles' in measureLayout(scene)))
  second.motion = scene.motions[1].id
  assert.ok(!('handles' in measureLayout(scene)))
})

test('Одинаковые ключи основания и кнопки не связывают детали из разных групп движения', () => {
  const scene = recipe(band({...drawers, handle: 'knob'}, {...drawers, handle: 'knob'}))
  const [first, second] = scene.motions
  for (const part of scene.parts.filter(p => p.motion === second.id)) {
    part.id = first.id + '.second' + part.id.slice(second.id.length)
    part.motion = first.id + '.second'
  }
  second.id = first.id + '.second'
  assert.equal(measureLayout(scene).handles, 2)
  scene.parts.find(p => p.id === second.id + '.handle.stem').motion = first.id
  assert.ok(!('handles' in measureLayout(scene)))
})

test('У корпуса с предельным количеством деталей доступны все уровни, включая полки без задней стенки', () => {
  const sections = Array.from({length: 10}, (_, i) => ({rows: [{kind: 'open', shelves: i === 9 ? 87 : 100}]}))
  const scene = compile({name: 'Архив', size: [4300, 3600, 360],
    cabinets: [{id: 'outer.group.1', back: 0, sections}]})
  assert.equal(scene.parts.length, 1000)
  assert.deepEqual(measureLayout(scene), {drawerRows: [], doorRows: [], handles: 0, openCells: 997,
    openColumns: [...Array(9).fill(101), 88]})
})

test('Глубокая секция позади другой секции не считается открытой по проекции', () => {
  const scene = compile({name: 'Два шкафа', size: [550, 940, 900],
    cabinets: [0, 450].map(z => ({id: 'cab.' + z, size: [550, 940, 450], origin: [0, 0, z],
      sections: [{rows: [{kind: 'open'}]}]}))})
  assert.ok(!('openCells' in measureLayout(scene)))
})

test('Нельзя распознать лежащую деталь как вертикальный фасад только по суффиксу', () => {
  const scene = recipe(band(drawers))
  const [face] = fronts(scene)
  face.size = [480, 18, 210]
  assert.ok(!('drawerRows' in measureLayout(scene)))
})

test('Одинаковое число ячеек в одну линию и в нескольких столбцах даёт разную раскладку', () => {
  const line = recipe(band({type: 'open', across: 6}))
  const columns = recipe(band({type: 'open', count: 2, across: 3}))
  assert.equal(measureLayout(line).openCells, 6)
  assert.equal(measureLayout(columns).openCells, 6)
  assert.deepEqual(measureLayout(line).openColumns, [1, 1, 1, 1, 1, 1])
  assert.deepEqual(measureLayout(columns).openColumns, [2, 2, 2])
})

test('Столбцы идут слева направо по геометрии, закрытые секции пропускаются, ширина может отличаться', () => {
  const open = count => ({type: 'open', count, weight: count})
  const columns = [open(2), {type: 'left', count: 2}, open(1), {type: 'panel'}, open(3)]
  for (const pedestal of ['left', 'right']) {
    const scene = compile(recipeSpec({...product(band(...columns)), size: [1780, 770, 1500], kind: 'desk',
      desk: {pedestal, perpendicular: true, support: 'panel'}}))
    scene.parts.reverse()
    assert.deepEqual(measureLayout(scene).openColumns, [2, 1, 3])
  }
  const mirrored = recipe(band(drawers), band(...columns.reverse()), band({type: 'pair', count: 1}))
  assert.deepEqual(measureLayout(mirrored).openColumns, [3, 1, 2])
  assert.equal(measureLayout(mirrored).openCells, 6)
})

test('При едином поясе соседние открытые ряды одной секции образуют столбец', () => {
  const scene = cabinet([{kind: 'open', count: 2}], [{kind: 'open'}], [{kind: 'open', shelves: 1}])
  assert.deepEqual(measureLayout(scene).openColumns, [2, 1, 2])
  assert.equal(measureLayout(scene).openCells, 5)
  const separated = cabinet([{kind: 'open'}, {kind: 'panel'}, {kind: 'open'}])
  assert.equal(measureLayout(separated).openCells, 2)
  assert.ok(!('openColumns' in measureLayout(separated)))
})

test('Разбивка по столбцам учитывает положение корпусов и обе границы по высоте с допуском на весь пояс', () => {
  const model = (offset, height) => compile({name: 'Библиотека', size: [1500, 1200, 380],
    cabinets: [2, 0, 1].map(n => ({id: 'case' + n, origin: [n * 500, n === 2 ? offset : n * 0.06, 0],
      size: [500, n === 2 ? height : 900, 380], sections: [{rows: [{kind: 'open', shelves: n}]}]}))})
  assert.deepEqual(measureLayout(model(0.1, 900)).openColumns, [1, 2, 3])
  for (const scene of [model(0.101, 900), model(0, 901), model(1, 899)]) {
    assert.equal(measureLayout(scene).openCells, 6)
    assert.ok(!('openColumns' in measureLayout(scene)))
  }
})
