import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs'
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs'
import { parseRecipe } from '../../scripts/approval3d/recipe-schema.mjs'

const drawers = {type: 'drawers', count: 2}
const basic = {name: 'Комод', kind: 'case', size: [600, 720, 400], bands: [{columns: [drawers]}]}
const table = {name: 'Стол', kind: 'desk', size: [1650, 765, 700], top: 'overhang',
  base: 'plinth', baseHeight: 65, frame: true, sideFrame: true, handle: 'bar', wood: ['front'],
  desk: {pedestal: 'both', pedestalWidth: 430, pedestalHeight: 610, thickness: 32, rail: true},
  bands: [{columns: [{type: 'open', count: 2}, {type: 'open'}]}, {columns: [drawers]}]}
const across = pedestal => ({...table, top: 'flush', size: [1650, 765, 1350],
  desk: {...table.desk, pedestal, perpendicular: true, support: 'panel', topDepth: 720, topInset: 120}})

const part = (scene, id) => scene.parts.find(p => p.id === id)
const member = (cabinetId, key, role, axis) => ({cabinetId, partId: cabinetId + '.' + key, role, axis})
const walls = id => [member(id, 'left', 'left', 0), member(id, 'right', 'right', 0),
  member(id, 'base', 'base', 1), member(id, 'top', 'top', 1)]

function checked(input, expected) {
  const members = []
  const spec = recipeSpec(input, members)
  assert.deepEqual(members, expected)
  const scene = compile(JSON.parse(JSON.stringify(spec)))
  assert.deepEqual(inspect(scene).errors, [])
  assert.deepEqual(scene.size, input.size)
  for (const {partId, axis} of members) {
    const p = part(scene, partId)
    assert.equal(p.size[axis], input.carcassThicknessMm ?? 18, partId)
    assert.equal(p.motion, undefined)
  }
  return scene
}

test('Список берётся из сборки корпуса с полным ID и локальными осями узких деталей', () => {
  const id = 'a.left.b1'
  const members = []
  const imitation = {id: 'extra.left', name: 'Левая боковина', material: 'oak', size: [16, 720, 400], min: [600, 0, 0]}
  const spec = {name: 'Секции', size: [616, 720, 400], parts: [imitation], cabinets: [
    {id, size: [600, 720, 400], thickness: 16, plinth: 80, back: 3, frontThickness: 22,
      sections: [{width: 36, rows: [{kind: 'open', shelves: 1}, {kind: 'open'}]},
        {rows: [{kind: 'drawer', count: 2}]}]}],
    overrides: {[id + '.left']: {material: 'black'}}}
  const scene = compile(spec, members)
  assert.deepEqual(members, [...walls(id), member(id, 's1.r1.shelf1', 'shelf', 1),
    member(id, 's1.r2.divider', 'horizontal', 1), member(id, 's2.divider', 'divider', 0)])
  assert.deepEqual(inspect(scene).errors, [])
  assert.equal(part(scene, id + '.left').material, 'black')
  assert.deepEqual(part(scene, id + '.s1.r1.shelf1').size, [12, 16, 353])
  assert.deepEqual(part(scene, id + '.s1.r2.divider').center, [22, 400, 189.5])
  assert.deepEqual(part(scene, id + '.s2.divider').size, [16, 608, 373])
  assert.deepEqual(part(scene, id + '.s2.r1.bottom').size, [514, 6, 345])
  assert.equal(part(scene, id + '.s2.r1.face').size[2], 22)
  assert.deepEqual([spec, spec].map(compile), [scene, scene])
  const empty = []
  compile({name: spec.name, size: spec.size, parts: [imitation], carcass: members}, empty)
  assert.deepEqual(empty, [])
})

test('По толщине пересчитываются проём и короб, фасады и ход остаются прежними', () => {
  const before = checked(basic, walls('unit.b1'))
  for (const t of [16, 17.375, 18]) {
    const after = checked({...basic, carcassThicknessMm: t}, walls('unit.b1'))
    assert.deepEqual(after.motions, before.motions)
    assert.deepEqual(part(after, 'unit.b1.base').size, [600 - 2 * t, t, 376])
    for (const row of ['unit.b1.s1.r1', 'unit.b1.s1.r2']) {
      assert.deepEqual(part(after, row + '.face'), part(before, row + '.face'))
      assert.deepEqual(part(after, row + '.bottom').size, [574 - 2 * t, 6, 348])
      assert.equal(part(after, row + '.left').size[0], 12)
      assert.equal(part(after, row + '.back').size[0], 550 - 2 * t)
    }
  }
})

test('Оба яруса каждой тумбы учитывают плиту, подъём цоколя и боковые рамки до поворота', () => {
  for (const input of [table, across('left'), across('right')]) {
    const sides = input === table ? ['left', 'right'] : [input.desk.pedestal]
    const expected = sides.flatMap(side => [...walls(side + '.b1'),
      member(side + '.b1', 's1.r1.shelf1', 'shelf', 1), member(side + '.b1', 's2.divider', 'divider', 0),
      ...walls(side + '.b2')])
    const before = checked(input, expected)
    const scene = checked({...input, carcassThicknessMm: 16}, expected)
    assert.deepEqual(scene.motions, before.motions)
    assert.deepEqual(scene.parts.map(p => p.id), before.parts.map(p => p.id))
    for (const p of scene.parts) {
      if (!expected.some(m => m.partId === p.id) && (!p.motion || p.role || p.material !== 'inside')) {
        assert.deepEqual(p, part(before, p.id))
      }
    }
    for (const side of sides) {
      const width = (input === table ? 430 : 1350 - 18) - 12
      assert.equal(part(scene, side + '.b1.s1.r1.shelf1').size[0], width / 2 - 24)
      assert.equal(part(scene, side + '.b2.s1.r1.bottom').size[0], width - 58)
      const wall = part(scene, side + '.b2.left')
      assert.equal(wall.center[1] - wall.size[1] / 2, 65)
      if (input !== table) assert.equal(wall.rotation[1], (side === 'left' ? 1 : -1) * Math.PI / 2)
    }
  }
})

test('Прежние байты спецификации и сцены сохраняются без параметра и при явных 18 мм', () => {
  assert.equal(Object.hasOwn(parseRecipe(table), 'carcassThicknessMm'), false)
  const legacy = recipeSpec(table)
  const bytes = JSON.stringify([legacy, compile(legacy)])
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '78de7f2d7db3fdde1a7799c25f3440be59958c91d4da130775f632efa60a3108')
  assert.deepEqual([table, table].map(recipeSpec), [legacy, legacy])
  const restored = recipeSpec({...table, carcassThicknessMm: 18})
  assert.equal(JSON.stringify([restored, compile(restored)]), bytes)
})

test('Предельная высота тумбы учитывает фактические две плиты после вычета крышки и цоколя', () => {
  const desk = {...table.desk, pedestalHeight: 65 + 18 + 34}
  const input = {...table, desk, bands: [{columns: [{type: 'open'}]}]}
  const scene = checked({...input, carcassThicknessMm: 16}, [...walls('left.b1'), ...walls('right.b1')])
  assert.equal(part(scene, 'left.b1.left').size[1], 34)
  assert.throws(() => recipeSpec({...input, carcassThicknessMm: 17}), /pedestalHeight/)
})

test('Ошибки ввода, отсутствие корпуса и невозможные проёмы не дают частичного списка', () => {
  for (const t of ['16', true, null, NaN, Infinity, -1, 0, 1_000_000.1]) {
    assert.throws(() => parseRecipe({...basic, carcassThicknessMm: t}), /carcassThicknessMm/)
  }
  assert.equal(parseRecipe({...basic, carcassThicknessMm: 1_000_000}).carcassThicknessMm, 1_000_000)
  assert.throws(() => recipeSpec({name: 'Стол', kind: 'desk', size: [900, 720, 500],
    desk: {support: 'panel'}, carcassThicknessMm: 16}), /корпус|тумб/)
  const members = []
  assert.throws(() => recipeSpec({...basic, carcassThicknessMm: 300}, members), /проём/)
  assert.throws(() => recipeSpec({...basic, carcassThicknessMm: 1e-16}, members), /толщин/)
  const open = {...basic, bands: [{columns: [{type: 'open'}]}]}
  assert.throws(() => recipeSpec({...open, depthToFront: true, carcassThicknessMm: 16}, members), /глубин/)
  assert.throws(() => compile({name: 'Полки', size: [100, 200, 300],
    cabinets: [{id: 'unit', sections: [{rows: [{kind: 'open'}]}]}], overrides: {typo: {material: 'oak'}}}, members), /typo/)
  assert.deepEqual(members, [])
})

test('Скругление не подменяет заданную толщину и узкий проём полки', () => {
  const members = [...walls('unit.b1'), member('unit.b1', 's1.r1.shelf1', 'shelf', 1)]
  const open = {...basic, bands: [{columns: [{type: 'open', count: 2}]}]}
  for (const [t, width] of [[1.25, 600], [16, 33]]) {
    const scene = checked({...open, size: [width, 720, 400], carcassThicknessMm: t}, members)
    const shelf = part(scene, 'unit.b1.s1.r1.shelf1')
    assert.deepEqual(shelf.size, [width - 2 * t, t, 376])
    assert.equal(shelf.radius, Math.min(t, width - 2 * t) / 2)
  }
})

test('При смене толщины сохраняется контрольный замер прежнего проёма и обнаруживается расхождение', () => {
  const opening = {id: 'inner', label: 'Проём', source: 'confirmed', axis: 'x', mm: 564,
    from: {part: 'unit.b1.left', edge: 'max'}, to: {part: 'unit.b1.right', edge: 'min'}}
  const input = {...basic, controlDimensions: [opening]}
  assert.equal(inspect(compile(recipeSpec(input))).ok, true)
  const scene = compile(recipeSpec({...input, carcassThicknessMm: 16}))
  assert.deepEqual(scene.controlDimensions, [opening])
  assert.match(inspect(scene).errors.join(' '), /Проём.*564.*568/)
})
