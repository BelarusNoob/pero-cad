import { test } from 'node:test'
import assert from 'node:assert/strict'
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs'
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs'
import { checkSectionAxes, mergeSectionAxes, sectionAxesSchema } from '../../scripts/approval3d/section-axes.mjs'

const band = (...columns) => ({columns})
const product = (...bands) => ({name: 'Корпус', kind: 'case', size: [2300, 2040, 500], bands})
const build = recipe => compile(recipeSpec(recipe))
const axis = (kind, xMm, row = 1) => ({kind, row, xMm})
const drawers = {type: 'drawers'}
const doors = axis('doors', [360, 720, 1150, 1580, 1940])
const open = axis('open', [360, 720, 1580, 1940])
const boxes = axis('drawers', open.xMm)
const wardrobe = {
  ...product(band({type: 'pair', across: 3}), band(...[2, 1, 3, 1, 2].map(count => ({type: 'open', count}))),
    band({...drawers, across: 5, count: 2})),
  sectionAxes: [doors, open, boxes, {...boxes, row: 2}]
}

test('Середину пары отделяем от оси перегородки. Короб, полка и полотно имеют разные ширины', () => {
  const scene = build(wardrobe)
  const part = id => scene.parts.find(p => p.id === 'unit.' + id)
  const walls = scene.parts.filter(p => p.id.startsWith('unit.b1.') && p.id.endsWith('.divider'))
  assert.deepEqual(walls.map(p => p.center[0]), [720, 1580])
  assert.equal(part('b1.s2.r1.left.face').size[0], 427)
  assert.equal(part('b2.s3.r1.shelf1').size[0], 842)
  assert.equal(part('b3.s3.r2.face').size[0], 857)
  assert.equal(part('b3.s3.r1.bottom').size[0], 816)
  assert.equal(inspect(scene).ok, true)
})

test('Строгий ввод и замена по ключу с наследованием остальных рядов без округления и мутации', () => {
  const values = [[], [0], [300, 235], [1, 1], [1, Infinity], [NaN], ['280'], [1_000_001], Array(100).fill(1)]
  const invalid = [[], [open, open], [{...open, row: 0}], [{...open, row: 2.5}], [{...open, row: 101}],
    [{...open, kind: 'panel'}], [{...open, status: 'confirmed'}], [axis('drawers', Array.from({length: 32}, (_, i) => i + 1))],
    ...values.map(x => [axis('open', x)])]
  for (const bad of invalid) {
    assert.equal(sectionAxesSchema.safeParse(bad).success, false)
    assert.throws(() => mergeSectionAxes([doors], bad))
  }
  assert.equal(mergeSectionAxes(), undefined)
  const next = axis('open', [360.0000345654123])
  const result = mergeSectionAxes([doors, open], [next, boxes])
  assert.deepEqual(result, [doors, next, boxes])
  result[1].xMm[0] = 100
  assert.equal(next.xMm[0], 360.0000345654123)
})

test('Условия файла дают предложение, только подтверждение сотрудника меняет статус', () => {
  const scene = build(wardrobe)
  const reports = checkSectionAxes(wardrobe, scene, [open])
  assert.deepEqual(reports, wardrobe.sectionAxes.map(row => ({...row, leftMm: 0, rightMm: 2300,
    linkedRows: row.kind === 'drawers' ? [1, 2] : [1], pairSeams: row.kind === 'doors' ? [1, 3, 5] : [],
    status: row === open ? 'confirmed' : 'proposed'})))
  assert.deepEqual(checkSectionAxes(wardrobe, scene).map(r => r.status), Array(4).fill('proposed'))
  assert.throws(() => checkSectionAxes(wardrobe, scene, [boxes]), /общ|связан/i)
  assert.throws(() => checkSectionAxes(wardrobe, scene, [{...open, xMm: [360.000001, ...open.xMm.slice(1)]}]), /ос[ие]/i)
  const plain = product(...wardrobe.bands)
  const proposal = checkSectionAxes(plain, build(plain))
  assert.deepEqual(proposal[2].xMm, [460, 920, 1380, 1840])
  assert.throws(() => checkSectionAxes(plain, build(plain), [axis('drawers', proposal[2].xMm)]))
  assert.deepEqual(checkSectionAxes(undefined, scene), [])
  assert.throws(() => checkSectionAxes(undefined, scene, [open]), /рецепт/i)
})

test('Пара и две одиночные створки различимы даже при одинаковых швах', () => {
  const single = {...product(band({type: 'left', across: 6})), sectionAxes: [doors]}
  const pair = {...product(wardrobe.bands[0]), sectionAxes: [doors]}
  const report = checkSectionAxes(single, build(single), [doors])[0]
  assert.deepEqual(report.xMm, doors.xMm)
  assert.deepEqual(report.pairSeams, [])
  assert.throws(() => checkSectionAxes(single, build(pair), [doors]))
  assert.throws(() => checkSectionAxes(pair, build(single), [doors]))
  assert.throws(() => build({...pair, size: [2320, 2040, 500]}), /пар/i)
  assert.throws(() => build({...pair, sectionAxes: [axis('doors', [360.0001, 720, 1150, 1580, 1940])]}), /пар/i)
})

test('Единственный ряд группы и противоречивые координаты требуют явного уточнения', () => {
  const first = axis('drawers', [510.05])
  const second = {...first, row: 2}
  const common = product(band({...drawers, count: 2, across: 2}))
  for (const sectionAxes of [[first], [second], [first, {...second, xMm: [510.050001]}]]) {
    assert.throws(() => build({...common, sectionAxes}), /общ|связан/i)
  }
  const split = {...product(band({...drawers, across: 4}), {...band({...drawers, across: 2}), weight: 2}),
    sectionAxes: [axis('drawers', [405, 1020, 1420]), second]}
  const scene = build(split)
  const report = checkSectionAxes(split, scene, [second])
  assert.deepEqual(report[0].xMm, [405, 1020, 1420])
  assert.ok(Math.abs(report[1].xMm[0] - 510.05) < 1e-10)
  assert.equal(split.sectionAxes[1].xMm[0], 510.05)
  assert.deepEqual(report.map(r => r.linkedRows), [[1], [2]])
  assert.ok(scene.parts.find(p => p.id === 'unit.b2.s2.r1.face').size[1] > scene.parts.find(p => p.id === 'unit.b1.s1.r1.face').size[1])
})

test('Свес, стойка и рамки учитываются до расчёта ширин, включая увеличенный зазор', () => {
  const x = 181.125047
  const recipe = {...product(band({type: 'left'}, {type: 'right'})), sideFrame: true, top: 'overhang',
    cornerOrnament: 'diamond', sideOrnament: 'diamond', frame: true, sectionAxes: [axis('doors', [x])]}
  for (const width of [2300, 2410]) {
    const changed = {...recipe, size: [width, 810, 450], carcassThicknessMm: 16}
    const scene = build(changed)
    const [report] = checkSectionAxes(changed, scene, changed.sectionAxes)
    assert.equal(report.leftMm, 71)
    assert.equal(report.rightMm, width - 71)
    assert.ok(Math.abs(report.xMm[0] - x) < 1e-10)
    const face = scene.parts.find(p => p.id === 'unit.b1.s1.r1.face')
    assert.equal(face.size[0], x - 71 - 7)
  }
  for (const coordinate of [70, 71, 72, 2229, 2230]) {
    assert.throws(() => build({...recipe, sectionAxes: [axis('doors', [coordinate])]}))
  }
})

test('Нельзя перенести шов на другой ряд, на смешанный ярус, на стол или в узкий короб', () => {
  const mixed = product(band(drawers, {type: 'open'}))
  const desk = {...product(band({...drawers, across: 2})), kind: 'desk', desk: {pedestal: 'left'}}
  const single = product(band(drawers), band({...drawers, across: 2}))
  for (const input of [mixed, desk, single]) {
    assert.throws(() => build({...input, sectionAxes: [axis('drawers', [210])]}), /ос[ие]|шв|ряд/i)
  }
  assert.deepEqual(checkSectionAxes(mixed, build(mixed)), [])
  assert.deepEqual(checkSectionAxes(desk, build(desk)), [])
  assert.equal(checkSectionAxes(single, build(single))[0].row, 2)
  for (const xMm of [[1140, 1160], [60], [2360]]) {
    assert.throws(() => build({...single, sectionAxes: [axis('drawers', xMm, 2)]}))
  }
})

function boundsOf(scene) {
  return new Map(scene.parts.map(({id, center, size}) => [id, {
    min: center.map((v, i) => v - size[i] / 2), max: center.map((v, i) => v + size[i] / 2)
  }]))
}

test('Прямой обмер всех фактических границ, в том числе внутренних швов и обоих рядов ящиков', () => {
  const scene = build(wardrobe)
  scene.parts.reverse()
  const check = boxes => checkSectionAxes(wardrobe, scene, wardrobe.sectionAxes, boxes)
  const bounds = boundsOf(scene)
  const face = bounds.get('unit.b1.s2.r1.left.face')
  face.max[0] += 0.0004
  assert.ok(Math.abs(check(bounds)[0].xMm[2] - 1150.0002) < 1e-10)
  const divider = bounds.get('unit.b2.s3.divider')
  divider.max[0] += 0.0006
  assert.ok(Math.abs(check(bounds)[1].xMm[1] - 720.0003) < 1e-10)
  for (const key of ['b1.left', 'b1.s2.r1.left.face', 'b1.s2.divider', 'b2.s3.divider',
    'b2.s3.r1.shelf1', 'b3.s3.r1.face', 'b3.s3.r2.face', 'b3.s2.divider', 'b3.s4.r1.bottom']) {
    const id = 'unit.' + key
    const modified = boundsOf(scene)
    modified.get(id).min[0] += 0.05
    assert.throws(() => check(modified), undefined, id)
    modified.delete(id)
    assert.throws(() => check(modified), undefined, id)
  }
  const shifted = boundsOf(scene)
  for (const box of shifted.values()) { box.min[0] += 10; box.max[0] += 10 }
  assert.throws(() => check(shifted))
  const changed = structuredClone(scene)
  changed.parts.find(p => p.id === 'unit.b1.s1.r1.left.face').motion = 'unit.b1.s1.r1.right'
  assert.throws(() => checkSectionAxes(wardrobe, changed, wardrobe.sectionAxes))
  changed.parts.push({...scene.parts[0], id: 'extra'})
  assert.throws(() => checkSectionAxes(wardrobe, changed, wardrobe.sectionAxes))
})

test('Фактические интервалы проверяются до округления, даже если каждая ось в пределах допуска', () => {
  const scene = build(wardrobe)
  for (const band of [1, 2, 3]) {
    const bounds = boundsOf(scene)
    for (const [index, dx] of [[2, -0.0008], [3, 0.0008]]) {
      const divider = bounds.get('unit.b' + band + '.s' + index + '.divider')
      divider.min[0] += dx
      divider.max[0] += dx
    }
    assert.throws(() => checkSectionAxes(wardrobe, scene, wardrobe.sectionAxes, bounds))
  }
})

test('Для слишком узкого короба уточняем оси и ширину проёма', () => {
  const narrow = {...product(band({...drawers, across: 2})), sectionAxes: [axis('drawers', [70])]}
  assert.throws(() => build(narrow), /короб|проём/i)
})

test('Повторное применение предложений с дробными швами пар и свесом сохраняет исходные веса', () => {
  const recipe = {...product(band({type: 'pair', weight: 1.53}, {type: 'right', weight: 0.85},
    {type: 'pair', across: 2, weight: 1.25})), sideFrame: true, top: 'overhang', cornerOrnament: 'diamond'}
  const saved = structuredClone(recipe)
  const [proposal] = checkSectionAxes(recipe, build(recipe))
  const sectionAxes = [axis('doors', proposal.xMm)]
  const next = {...recipe, sectionAxes}
  const [confirmed] = checkSectionAxes(next, build(next), sectionAxes)
  assert.deepEqual(confirmed.pairSeams, [1, 4, 6])
  assert.ok(confirmed.xMm.every((value, i) => Math.abs(value - proposal.xMm[i]) < 1e-10))
  assert.deepEqual(recipe, saved)
})

test('Противоречие контрольному размеру и перестановка полок блокируют проверку осей', () => {
  const recipe = {...wardrobe, controlDimensions: [{id: 'leaf', label: 'Створка', source: 'confirmed', axis: 'x',
    from: {part: 'unit.b1.s1.r1.left.face', edge: 'min'}, to: {part: 'unit.b1.s1.r1.left.face', edge: 'max'}, mm: 355}]}
  assert.throws(() => checkSectionAxes(recipe, build(recipe), [doors]), /Створка/)
  const scene = build(wardrobe)
  scene.parts.find(p => p.id === 'unit.b2.s1.r1.shelf1').center[0] += 360
  assert.throws(() => checkSectionAxes(wardrobe, scene, [open]))
})
