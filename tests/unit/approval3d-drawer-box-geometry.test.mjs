import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs'
import { recipeSpec, recipeSections } from '../../scripts/approval3d/recipe.mjs'
import { parseRecipe } from '../../scripts/approval3d/recipe-schema.mjs'
import { assertDrawerBoxPanels, drawerBoxSchema } from '../../scripts/approval3d/drawer-box.mjs'

const basic = {name: 'Тумба', kind: 'case', top: 'none', size: [720, 612, 522],
  bands: [{columns: [{type: 'drawers', count: 3}]}]}
const overlay = {bottom: 'overlay', wallMm: 12, bottomMm: 6, gapMm: 13, depthMm: 470, travelMm: 376, riseMm: 0}
const inset = {bottom: 'insetRear', wallMm: 15, bottomMm: 10, gapMm: 9, depthMm: 420, travelMm: 350, riseMm: 8}
const row = 'unit.b1.s1.r1'
const piece = (scene, id) => scene.parts.find(p => p.id === id)
const build = recipe => compile(JSON.parse(JSON.stringify(recipeSpec(recipe))))
const outer = scene => scene.parts.filter(p => !p.motion || !/\.(?:left|right|front|back|bottom)$/.test(p.id))

function panel(scene, motion, key, min, size) {
  const p = piece(scene, motion + '.' + key)
  assert.equal(p.motion, motion)
  assert.equal(p.material, 'inside')
  assert.deepEqual(p.size, size)
  assert.deepEqual(p.center.map((v, i) => v - p.size[i] / 2), min)
}

test('Прежняя сцена и явный накладной короб с теми же размерами совпадают побайтно', () => {
  assert.equal(Object.hasOwn(parseRecipe(basic), 'drawerBox'), false)
  const bytes = recipe => {
    const spec = recipeSpec(recipe)
    return JSON.stringify([spec, compile(spec)])
  }
  const legacy = bytes(basic)
  assert.equal(createHash('sha256').update(legacy).digest('hex'),
    'fd3e6480a0963e4ea4063775527ff21b1b6a78dcaff4e2b467e8954f6cdacaa7')
  assert.equal(bytes({...basic, drawerBox: overlay}), legacy)
  assert.deepEqual(parseRecipe({...basic, drawerBox: overlay}).drawerBox, overlay)
})

test('Вкладное дно стыкуется с задней стенкой и фасадом в реальных границах каждого ряда', () => {
  const scene = build({...basic, drawerBox: inset})
  const before = build(basic)
  assert.deepEqual(outer(scene), outer(before))
  assert.deepEqual(scene.motions, before.motions.map(m => ({...m, delta: [0, 0, 350]})))
  assert.deepEqual(inspect(scene).errors, [])
  for (const [motion, y, h] of [[row, 37, 150], ['unit.b1.s1.r2', 239, 152], ['unit.b1.s1.r3', 443, 150]]) {
    panel(scene, motion, 'left', [27, y, 84], [15, h, 420])
    panel(scene, motion, 'right', [678, y, 84], [15, h, 420])
    panel(scene, motion, 'back', [42, y + 8, 84], [636, h - 8, 15])
    panel(scene, motion, 'bottom', [42, y + 8, 99], [636, 10, 405])
    assert.equal(piece(scene, motion + '.front'), undefined)
  }
})

test('Накладное дно под обеими планками и стенками, дробные размеры и полный ход без подгонки', () => {
  const drawerBox = {...overlay, gapMm: 8.25, wallMm: 14.5, bottomMm: 9.5, heightMm: 133.75, depthMm: 499, travelMm: 499}
  const scene = build({...basic, drawerBox})
  panel(scene, row, 'bottom', [26.25, 30, 5], [667.5, 9.5, 499])
  panel(scene, row, 'left', [26.25, 39.5, 5], [14.5, 133.75, 499])
  panel(scene, row, 'right', [679.25, 39.5, 5], [14.5, 133.75, 499])
  panel(scene, row, 'back', [40.75, 39.5, 5], [638.5, 133.75, 14.5])
  panel(scene, row, 'front', [40.75, 39.5, 489.5], [638.5, 133.75, 14.5])
  assert.deepEqual(scene.motions[0].delta, [0, 0, 499])
  assert.deepEqual(inspect(scene).errors, [])
})

test('Недопустимый размер даже в одном проёме прерывает весь расчёт', () => {
  const input = {...basic, bands: [{columns: [{type: 'drawers'}, {type: 'drawers', count: 3}]}]}
  const members = []
  for (const patch of [{travelMm: 420.01}, {depthMm: 500.01}, {heightMm: 150.01},
    {heightMm: 18}, {wallMm: 157.5}, {gapMm: 151.5}, {bottomMm: 142}, {riseMm: 140}]) {
    assert.throws(() => recipeSpec({...input, drawerBox: {...inset, ...patch}}, members), /короб|ящик|стенк|дна|ход/iu)
    assert.deepEqual(members, [])
  }
  const scene = build({...input, drawerBox: {...inset, heightMm: 150, depthMm: 500}})
  assert.deepEqual(inspect(scene).errors, [])
  assert.equal(piece(scene, row + '.left').size[1], 150)
})

test('Дробная высота ровно на границе проёма сохраняется и в последнем ряду', () => {
  const recipe = {...basic, size: [720, 612.3, 522], drawerBox: {...inset, heightMm: 150.1}}
  const scene = build(recipe)
  for (const {id} of scene.motions) assert.equal(piece(scene, id + '.left').size[1], 150.1)
  assert.deepEqual(inspect(scene).errors, [])
  assert.throws(() => build({...recipe, drawerBox: {...inset, heightMm: 150.1000001}}), /высоты/)
})

test('Оба вида корпуса и разные ярусы сохраняют отделку, привязки и движения дверей', () => {
  const decorated = {...basic, size: [1450, 798, 610], base: 'plinth', baseHeight: 55, top: 'flush',
    frame: true, sideFrame: true, handle: 'knob', colors: {inside: '#d3b392', handle: '#332222'}, wood: ['front'],
    bands: [{columns: [{type: 'drawers', across: 2, handleCount: 2}], colors: {front: '#1280be'}},
      {weight: 2, columns: [{type: 'drawers', count: 2}, {type: 'right', count: 1}]}],
    carcassThicknessMm: 17.5}
  const desk = {...decorated, kind: 'desk', desk: {pedestal: 'both', pedestalWidth: 526, thickness: 32, rail: true}}
  for (const recipe of [decorated, desk]) {
    const before = build(recipe)
    const source = structuredClone(recipe)
    const expected = recipeSections(recipe)
    for (const drawerBox of [overlay, inset]) {
      const after = build({...recipe, drawerBox})
      assert.deepEqual(outer(after), outer(before))
      assert.deepEqual(after.materials, before.materials)
      assert.deepEqual(after.size, before.size)
      assert.deepEqual(after.motions, before.motions.map(m => m.kind === 'slide' ? {...m, delta: [0, 0, drawerBox.travelMm]} : m))
      assert.deepEqual(recipeSections({...recipe, drawerBox}).members, expected.members)
      for (const {id, kind} of after.motions) {
        if (kind !== 'slide') continue
        const face = piece(after, id + '.face')
        const side = piece(after, id + '.left')
        assert.equal(side.size[0], drawerBox.wallMm)
        assert.equal(side.size[2], drawerBox.depthMm)
        assert.equal(side.center[2] + side.size[2] / 2, face.center[2] - face.size[2] / 2)
        assert.equal(side.material, piece(before, id + '.left').material)
      }
      const check = inspect(after)
      assert.deepEqual(check.errors, [])
      assert.deepEqual(check.warnings, [])
    }
    assert.deepEqual(recipe, source)
    assert.deepEqual(build(recipe), before)
  }
})

test('Оси задают разные проёмы, расчётная и явно заданная высота не смешиваются', () => {
  const recipe = {...basic, bands: [{columns: [{type: 'drawers', across: 2}]}],
    sectionAxes: [{kind: 'drawers', row: 1, xMm: [75]}]}
  assert.throws(() => build(recipe), /узкий проём/)
  const drawerBox = {...inset, wallMm: 10, gapMm: 5}
  const scene = build({...recipe, drawerBox})
  panel(scene, row, 'bottom', [33, 45, 94], [18, 10, 410])
  panel(scene, 'unit.b1.s2.r1', 'bottom', [99, 45, 94], [588, 10, 410])
  assert.deepEqual(inspect(scene).errors, [])
  assert.equal(piece(scene, row + '.left').size[1], 180)
  const explicit = build({...recipe, drawerBox: {...drawerBox, heightMm: 240}})
  assert.equal(piece(explicit, row + '.left').size[1], 240)
  assert.deepEqual(inspect(explicit).errors, [])
})

test('Схема различает тип дна, проверяет полноту и фактические границы B3D', () => {
  for (const profile of [inset, overlay]) {
    assert.deepEqual(drawerBoxSchema.parse(profile), profile)
    for (const key of Object.keys(profile)) {
      assert.equal(drawerBoxSchema.safeParse({...profile, [key]: undefined}).success, false, key)
      for (const value of ['2', -2, Infinity, NaN, true, null]) {
        assert.equal(drawerBoxSchema.safeParse({...profile, [key]: value}).success, false, key)
      }
    }
  }
  for (const patch of [{travelMm: 0.0099}, {depthMm: 13_500, travelMm: 12_001}, {wallMm: 1e-6},
    {heightMm: 1_000_001}, {bottomMm: 1e-8}, {gapMm: 0}, {riseMm: 0}, {bottom: 'groove'}, {extra: 1}]) {
    assert.equal(drawerBoxSchema.safeParse({...inset, ...patch}).success, false, JSON.stringify(patch))
  }
  assert.equal(drawerBoxSchema.safeParse({...overlay, riseMm: 1}).success, false)
  assert.equal(drawerBoxSchema.safeParse({...overlay, depthMm: 24, travelMm: 20}).success, false)
  assert.equal(drawerBoxSchema.safeParse({...inset, depthMm: 15, travelMm: 10}).success, false)
  assert.equal(drawerBoxSchema.safeParse({...inset, depthMm: 12_000, travelMm: 12_000}).success, true)
  assert.deepEqual(build({...basic, drawerBox: {...inset, travelMm: 0.01}}).motions[0].delta, [0, 0, 0.01])
})

test('Короб нельзя применить к дверям, столу с крылом или к противоречивым размерам ряда', () => {
  const recipe = {...basic, drawerBox: inset}
  assert.throws(() => recipeSpec({...recipe, bands: [{columns: [{type: 'pair'}]}]}), /ящик/)
  for (const desk of [{perpendicular: true}, {wing: 'left'}]) {
    assert.throws(() => recipeSpec({...recipe, kind: 'desk', desk: {pedestal: 'right', ...desk}}), /прям/)
  }
  const spec = overrides => ({name: basic.name, size: basic.size,
    cabinets: [{id: 'a', sections: [{rows: [{kind: 'drawer', drawerBox: inset, ...overrides}]}]}]})
  for (const key of ['travel', 'boxDepth', 'boxHeight']) {
    assert.throws(() => compile(spec({[key]: 100})), /Не применяется/)
  }
  assert.throws(() => compile(spec({kind: 'door'})), /drawerBox/)
  assert.throws(() => compile({...spec({}), drawerBox: overlay}), /короб|drawerBox/)
})

test('В эскизе сохраняется физическая толщина панели даже при малой глубине или тонком дне', () => {
  const shallow = {...inset, depthMm: 25, travelMm: 21}
  const scene = build({...basic, drawerBox: shallow})
  assert.deepEqual(piece(scene, row + '.bottom').size, [636, 10, 10])
  const thin = build({...basic, drawerBox: {...inset, bottomMm: 1.25}})
  assert.equal(piece(thin, row + '.bottom').radius, 0.625)
  for (const patch of [{depthMm: 24.9}, {heightMm: 23}, {gapMm: 320}, {riseMm: 1e-20}, {gapMm: 1e-20}]) {
    assert.throws(() => build({...basic, drawerBox: {...shallow, ...patch}}), /ящик|короб/)
  }
})

test('В одной спецификации нельзя потерять или заменить настройку части ящиков', () => {
  const spec = second => ({name: basic.name, size: basic.size, cabinets: [{id: 'a', sections: [
    {rows: [{kind: 'drawer', drawerBox: inset}, {kind: 'drawer', drawerBox: second}]}]}]})
  const left = piece(compile(spec({...inset})), 'a.s1.r2.left')
  assert.equal(left.size[0], inset.wallMm)
  for (const second of [overlay, undefined, {...inset, travelMm: 300}]) {
    assert.throws(() => compile(spec(second)), /короб|ящик/)
  }
})

test('Индивидуальная отделка не меняет ось толщины или вид панели при выгрузке', () => {
  const raw = {name: basic.name, size: basic.size,
    cabinets: [{id: 'a', sections: [{rows: [{kind: 'drawer', drawerBox: inset}]}]}],
    overrides: {'a.s1.r1.bottom': {grain: 'y'}}}
  assert.throws(() => compile(raw), /толщин|плоскость/)
  const flat = recipeSpec({...basic, drawerBox: inset})
  const changed = (key, grain) => compile({...flat, overrides: {[row + '.' + key]: {grain}}})
  for (const [part, axis] of [['bottom', 'y'], ['left', 'x'], ['right', 'x'], ['back', 'z']]) {
    assert.throws(() => assertDrawerBoxPanels(changed(part, axis), inset), /толщин|плоскость/)
  }
  const shallow = {...inset, depthMm: 25, travelMm: 21}
  const tie = compile({...recipeSpec({...basic, drawerBox: shallow}), overrides: {[row + '.bottom']: {grain: 'y'}}})
  assert.throws(() => assertDrawerBoxPanels(tie, shallow), /толщин|плоскость/)
  assert.doesNotThrow(() => assertDrawerBoxPanels(changed('bottom', 'z'), inset))
  delete raw.cabinets[0].sections[0].rows[0].drawerBox
  assert.equal(piece(compile(raw), 'a.s1.r1.bottom').grain, 'y')
})

test('Проверка обнаруживает нарушенный замер и препятствие только в середине хода', () => {
  const controlDimensions = [{id: 'width', label: 'Ширина дна', axis: 'x', mm: 658, source: 'confirmed',
    from: {part: row + '.bottom', edge: 'min'}, to: {part: row + '.bottom', edge: 'max'}}]
  assert.deepEqual(inspect(build({...basic, controlDimensions})).errors, [])
  const changed = build({...basic, controlDimensions, drawerBox: inset})
  assert.deepEqual(changed.controlDimensions, controlDimensions)
  assert.match(inspect(changed).errors.join(' '), /Ширина дна.*658.*636/)
  const spec = recipeSpec({...basic, drawerBox: inset})
  spec.size[2] += 500
  spec.parts.push({id: 'obstacle', name: 'Планка', material: 'inside', center: [360, 105, 700], size: [80, 20, 10]})
  const result = inspect(compile(spec))
  assert.equal(result.ok, false)
  assert.match(result.errors.join(' '), /face и obstacle при открывании/)
})
