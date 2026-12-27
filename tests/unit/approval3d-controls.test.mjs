import test from 'node:test'
import assert from 'node:assert/strict'
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs'
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs'
import { assertControlDimensionsPreserved as preserve, measureControlDimensions, controlDimensionsSchema } from '../../scripts/approval3d/geometry-controls.mjs'

const edge = (part, edge) => ({part, edge})
const seam = (...seam) => ({seam})
const between = {
  id: 'step', label: 'Между швами', source: 'drawing', axis: 'y', mm: 100,
  from: seam('a', 'b'), to: seam('b', 'c')
}
const panel = (id, y) => ({id, name: id, min: [0, y, 0], size: [80, 96, 18], material: 'oak'})
const model = {
  name: 'Фасады', size: [80, 296, 18], parts: [panel('a', 0), panel('b', 100), panel('c', 200)],
  controlDimensions: [between]
}

test('высота между швами включает по половине зазора с каждой стороны', () => {
  const scene = compile(model)
  const result = inspect(scene)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.controlDimensions, [
    {...between, actualMm: 100, deltaMm: 0, start: [40, 98, 9], end: [40, 198, 9]}
  ])
  scene.controlDimensions[0].mm = 104
  const wrong = inspect(scene)
  assert.equal(wrong.ok, false)
  assert.match(wrong.errors.join(' '), /Между швами.*104.*100/)
})

test('явный замер из краткой модели переходит в полную модель, сцену и проверку', () => {
  const input = {kind: 'desk', name: 'Столешница', size: [800, 24, 450], desk: {}}
  const width = {id: 'width', label: 'Ширина', source: 'confirmed', axis: 'x', mm: 800, from: edge('top', 'min'), to: edge('top', 'max')}
  const original = recipeSpec(input)
  const plain = compile(original)
  for (const entity of [original, plain, inspect(plain)]) assert.equal('controlDimensions' in entity, false)
  const spec = recipeSpec({...input, controlDimensions: [width]})
  assert.deepEqual(spec.controlDimensions, [width])
  const scene = compile(spec)
  assert.deepEqual(scene.controlDimensions, [width])
  assert.deepEqual(inspect(scene).controlDimensions, [
    {...width, actualMm: 800, deltaMm: 0, start: [0, 12, 225], end: [800, 12, 225]}
  ])
})

test('можно дописать и переставить контрольные размеры с сохранением прежних определений', () => {
  const added = {...between, id: 'b', from: edge('b', 'min'), to: edge('b', 'max'), mm: 96}
  const after = {controlDimensions: [added, {...between, label: ' Между швами  '}]}
  preserve(model, after)
  preserve(after, {controlDimensions: [between, added]})
  assert.throws(() => preserve(model, {}), /Между швами/)
  for (const changes of [{id: 'other'}, {label: 'Высота'}, {source: 'confirmed'}, {mm: 101}, {from: added.from}, {axis: 'x'}]) {
    assert.throws(() => preserve(model, {controlDimensions: [{...between, ...changes}]}), /Между швами/)
  }
})

const readback = () => new Map([
  ['a', {min: [0, 0, 0], max: [80, 96, 18]}],
  ['b', {min: [0, 100, 0], max: [80, 196, 18]}],
  ['c', {min: [0, 200, 0], max: [80, 296, 18]}]
])

test('при перепроверке точки и расстояние получаются из границ B3D', () => {
  const scene = compile(model)
  const actual = readback()
  actual.get('b').max[1] += 0.0008
  const [dimension] = measureControlDimensions(scene, actual)
  assert.equal(dimension.end[1], 198.0004)
  assert.equal(dimension.actualMm, 198.0004 - 98)
  assert.equal(dimension.deltaMm, dimension.actualMm - 100)
  actual.get('b').max[1] = 196.01
  assert.throws(() => measureControlDimensions(scene, actual), /Между швами.*100.*100\.00/)
})

test('проверяются подмена, потеря и недостоверные границы всех деталей, включая не участвующие в замере', () => {
  const scene = compile({...model, controlDimensions: [
    {...between, from: edge('a', 'min'), to: edge('a', 'max'), mm: 96}
  ]})
  for (const change of [
    m => m.delete('c'), m => m.set('other', m.get('c')), m => m.set('c', m.get('b')),
    m => { m.get('c').max[0] = NaN }, m => { m.get('b').min[0] = 80 },
    m => { m.get('c').max = [80, 296] }, m => { m.get('b').min[2] += 1 }
  ]) {
    const actual = readback()
    change(actual)
    assert.throws(() => measureControlDimensions(scene, actual), /границ|детал/i)
  }
  assert.throws(() => measureControlDimensions(scene, {}), /границ|детал/i)
  assert.deepEqual(measureControlDimensions({...scene, controlDimensions: undefined}), [])
})

test('повороты на четверть оборота и радиус сохраняют номинальные грани, просвет и габарит через другую деталь', () => {
  const panelB = {id: 'face', axis: 'y', from: edge('b', 'min'), to: edge('b', 'max'), label: 'Полотно', source: 'confirmed', mm: 96}
  const gap = {...panelB, id: 'gap', label: 'Просвет', from: edge('a', 'max'), to: edge('b', 'min'), mm: 4, source: 'calculated'}
  const height = {...panelB, id: 'height', label: 'Высота', from: edge('a', 'min'), to: edge('c', 'max'), mm: 296}
  const depth = {...panelB, id: 'depth', label: 'Толщина', axis: 'z', mm: 18}
  const scene = compile({...model, controlDimensions: [panelB, between, gap, height, depth]})
  Object.assign(scene.parts[1], {shape: 'box', size: [96, 80, 18], radius: 3, rotation: [0, Math.PI, -Math.PI / 2]})
  const checks = inspect(scene)
  assert.deepEqual(checks.errors, [])
  assert.deepEqual(checks.controlDimensions.map(d => d.actualMm), [96, 100, 4, 296, 18])
  assert.deepEqual(checks.controlDimensions.at(-1).start, [40, 148, 0])
  assert.deepEqual(checks.controlDimensions, measureControlDimensions(scene, readback()))
})

test('полуобороты и нечётное число четвертей оборота по-разному переставляют размеры панели', () => {
  const height = {...between, from: edge('a', 'min'), to: edge('a', 'max')}
  const scene = compile({...model, parts: [{...panel('a', 0), size: [80, 36, 18]}], controlDimensions: [height]})
  const part = scene.parts[0]
  part.center = [40, 40, 9]
  for (const [quarters, mm] of [[17, 80], [-17, 80], [2, 36], [22, 36], [-22, 36]]) {
    part.rotation = [0, 0, quarters * Math.PI / 2]
    scene.controlDimensions[0].mm = mm
    const [measurement] = measureControlDimensions(scene)
    assert.equal(measurement.actualMm, mm)
    assert.deepEqual(measurement.start, [40, mm === 80 ? 0 : 22, 9])
  }
  for (const angle of [Math.PI / 3, 22 * Math.PI / 2 + 1e-12, 2 ** 53 * Math.PI / 2]) {
    part.rotation[2] = angle
    assert.throws(() => measureControlDimensions(scene), /прямоугольная деталь/)
  }
})

test('на неподдержанную деталь нельзя привязать ни край, ни шов', () => {
  for (const change of [{role: 'handle'}, {shape: 'sphere'}, {shape: 'cylinder'},
    {rotation: [0, 0, Math.PI / 4]}, {rotation: [0, Math.PI / 2 + 1e-12, 0]},
    {shape: 'prism', outline: [[-40, -9], [40, -9], [-40, 9]]}]) {
    const scene = compile(model)
    Object.assign(scene.parts[1], change)
    assert.throws(() => measureControlDimensions(scene, readback()), /Между швами.*детал/)
    scene.controlDimensions = [{...between, from: edge('b', 'min'), to: edge('b', 'max'), mm: 96}]
    assert.throws(() => measureControlDimensions(scene), /Между швами.*детал/)
  }
})

test('стык допускает контакт и зазор до 10 мм, требует верного порядка и пересечения по двум поперечным осям', () => {
  for (const gap of [0, 10, 10.001, -0.001]) {
    const scene = compile(model)
    scene.parts[1].center[1] = 144 + gap
    scene.parts[2].center[1] = 244 + gap
    scene.controlDimensions[0].mm = 98 + gap / 2
    if (gap === 0 || gap === 10) assert.equal(measureControlDimensions(scene)[0].start[1], 96 + gap / 2)
    else assert.throws(() => measureControlDimensions(scene), /шв|стык/)
  }
  for (const center of [[120, 148, 9], [40, 148, 27], [140, 148, 9]]) {
    const scene = compile(model)
    scene.parts[1].center = center
    assert.throws(() => measureControlDimensions(scene), /шв|стык/)
  }
  const scene = compile(model)
  scene.controlDimensions[0].from = seam('b', 'a')
  assert.throws(() => measureControlDimensions(scene), /шв|стык/)
  scene.controlDimensions[0].from = seam('a', 'unknown')
  assert.match(inspect(scene).errors.join(), /Между швами.*unknown/)
})

test('привязка в центре пересечения граней. Третья деталь не должна занимать даже часть зазора', () => {
  const scene = compile(model)
  scene.parts[1].center = [60, 148, 11]
  assert.deepEqual(measureControlDimensions(scene)[0].start, [50, 98, 10])
  const obstacle = {id: 'bar', name: 'Планка', material: 'oak', size: [8, 1, 8], center: [16, 97, 8]}
  scene.parts.push(obstacle)
  assert.deepEqual(measureControlDimensions(scene)[0].start, [50, 98, 10])
  obstacle.center[0] += 0.1
  assert.throws(() => measureControlDimensions(scene), /шов|шва/i)
  obstacle.shape = 'cylinder'
  assert.throws(() => measureControlDimensions(scene), /шов|шва/i)
})

test('шов проверяется повторно по фактическим границам всех деталей', () => {
  const scene = compile(model)
  scene.parts.push({id: 'extra', name: 'Планка', material: 'oak', size: [8, 1, 8], center: [84, 98, 8]})
  const actual = readback()
  actual.set('extra', {min: [79.9995, 97.5, 4], max: [88, 98.5, 12]})
  assert.equal(measureControlDimensions(scene).length, 1)
  assert.throws(() => measureControlDimensions(scene, actual), /шов|шва/i)
})

test('порог 0,001 мм включителен. Сравнение без округления и только в положительном направлении', () => {
  for (const mm of [99.999, 100.001]) {
    const scene = compile({...model, controlDimensions: [{...between, mm}]})
    assert.equal(measureControlDimensions(scene)[0].deltaMm, 100 - mm)
  }
  const scene = compile(model)
  scene.controlDimensions[0].mm = 100.0010001
  assert.match(inspect(scene).errors.join(), /100\.0010001.*100/)
  scene.controlDimensions = [{...between, from: between.to, to: between.from}]
  assert.match(inspect(scene).errors.join(), /100.*-100/)
})

test('вычитание дробных координат не сдвигает границу допуска отрезка и цепочки', () => {
  const height = {...between, from: edge('a', 'min'), to: edge('a', 'max'), mm: 20.101}
  const scene = compile({...model, parts: [{...panel('a', 50), size: [80, 20.1, 18]}], controlDimensions: [height]})
  const [dimension] = measureControlDimensions(scene)
  assert.equal(dimension.actualMm, 70.1 - 50)
  assert.equal(dimension.deltaMm, dimension.actualMm - 20.101)
  scene.controlDimensions[0].mm = 20.1010005
  assert.throws(() => measureControlDimensions(scene), /20\.1010005/)

  const chain = compile({...model, parts: [
    {...panel('a', 50), size: [80, 10, 18]}, {...panel('b', 60), size: [80, 10.1, 18]}
  ], controlDimensions: [
    {...height, mm: 10.0005}, {...height, id: 'next', from: height.to, to: edge('b', 'max'), mm: 10.1005}
  ]})
  assert.equal(measureControlDimensions(chain).length, 2)
  chain.controlDimensions[1].mm = 10.1005005
  assert.throws(() => measureControlDimensions(chain), /цепоч/i)
})

test('сверка границ B3D учитывает машинную ошибку координаты на пороге допуска', () => {
  const scene = compile(model)
  scene.parts.push({id: 'extra', name: 'Планка', material: 'oak', size: [0.1, 1, 8], center: [50.05, 32, 30]})
  const actual = readback()
  actual.set('extra', {min: [50, 31.5, 26], max: [50.101, 32.5, 34]})
  assert.equal(measureControlDimensions(scene, actual).length, 1)
  actual.get('extra').max[0] = 50.1010005
  assert.throws(() => measureControlDimensions(scene, actual), /границ/i)
})

test('накапливаемое отклонение проверяется для всей цепочки по общим привязкам в любом порядке', () => {
  const lower = {...between, id: 'lower', label: 'Нижняя часть', from: edge('a', 'min'), to: between.from, mm: 98}
  const upper = {...between, id: 'upper', label: 'Верхняя часть', from: between.to, to: edge('c', 'max'), mm: 98}
  const scene = compile({...model, controlDimensions: [upper, between, lower]})
  assert.deepEqual(measureControlDimensions(scene).map(d => d.actualMm), [98, 100, 98])
  for (const d of scene.controlDimensions) d.mm -= 0.0004
  assert.match(inspect(scene).errors.join(), /цепоч.*295\.998.*296/i)
  scene.controlDimensions[0].from = edge('c', 'min')
  scene.controlDimensions[0].mm = 95.9996
  assert.equal(measureControlDimensions(scene).length, 3)
})

test('определения строги, ограничены и не допускают повтор отрезка под другим именем', () => {
  const valid = Array.from({length: 48}, (_, i) => ({
    ...between, id: 'key' + i, label: ' Ящик ', from: edge('base' + i, 'min')
  }))
  assert.equal(controlDimensionsSchema.parse(valid).at(-1).label, 'Ящик')
  const invalid = [
    null, [], {}, [...valid, between], [between, {...between, to: edge('b', 'max')}],
    [between, {...between, id: 'other'}], [between, {...between, id: 'other', from: between.to, to: between.from}],
    ...[
      {id: '   '}, {id: ' x\t'}, {id: 'x'.repeat(101)}, {id: '__proto__'}, {label: ' '}, {label: 'x'.repeat(101)},
      {label: 'x\u0000'}, {label: 'x\u202e'}, {label: '\ufeffy'}, {label: 'x\u200b'}, {axis: 'w'},
      {from: edge('constructor', 'min')}, {to: seam('a', 'prototype')}, {from: seam('b', 'b')},
      {from: seam('a', 'b', 'c')}, {from: edge('x'.repeat(121), 'min')}, {to: between.from},
      {from: {...between.from, edge: 'min'}}, {from: {...edge('a', 'min'), extra: 1}},
      {source: 'assumed'}, {mm: 0}, {mm: -1}, {mm: 100001}, {mm: Infinity}, {mm: NaN}, {extra: 1}
    ].map(fields => [{...between, ...fields}])
  ]
  const scene = compile(model)
  for (const controlDimensions of invalid) {
    assert.equal(controlDimensionsSchema.safeParse(controlDimensions).success, false, JSON.stringify(controlDimensions))
    assert.throws(() => compile({...model, controlDimensions}), /контрольные размеры/i)
    assert.throws(() => recipeSpec({kind: 'desk', name: 'Стол', size: [800, 24, 450], desk: {}, controlDimensions}), /контрольные размеры/i)
    assert.throws(() => preserve({}, {controlDimensions}), /контрольных размеров/i)
    const raw = {...scene, controlDimensions}
    assert.throws(() => measureControlDimensions(raw), /контрольных размеров/i)
    assert.equal(inspect(raw).ok, false)
  }
})

test('непроверенная сцена с дублированным ключом и неверными границами отклоняется', () => {
  for (const change of [{id: 'a'}, {size: [80, NaN, 18]}, {center: [Infinity, 148, 9]}, {size: [0, 0, 0]}]) {
    const scene = compile(model)
    Object.assign(scene.parts[1], change)
    assert.throws(() => measureControlDimensions(scene), /детали/)
    assert.equal(inspect(scene).ok, false)
  }
})

test('контроль проёма у полки ссылается на созданные при сборке детали, не меняет источник габаритов', () => {
  const opening = {
    id: 'opening', source: 'drawing', label: 'Нижний проём', axis: 'y', mm: 336,
    from: edge('cab.base', 'max'), to: edge('cab.s1.r1.shelf1', 'min')
  }
  const spec = {name: 'Открытый шкаф', size: [600, 720, 400], controlDimensions: [opening],
    cabinets: [{id: 'cab', thickness: 16, back: 3, sections: [{rows: [{kind: 'open', shelves: 1}]}]}]}
  const scene = compile(spec)
  assert.equal(scene.dimensionSources.height, 'assumed')
  assert.deepEqual(inspect(scene).controlDimensions, [
    {...opening, actualMm: 336, deltaMm: 0, start: [300, 16, 201.5], end: [300, 352, 191.5]}
  ])
  scene.parts.find(p => p.id.endsWith('shelf1')).center[1] += 1
  const report = inspect(scene)
  assert.deepEqual(report.overallSize, spec.size)
  assert.match(report.errors.join(), /Нижний проём.*336.*337/)
})

test('дубли ключей после нормализации и неполные данные карты не подменяют исходные идентификаторы', () => {
  const scene = compile(model)
  scene.parts.push({...scene.parts[0], id: ' a '})
  assert.throws(() => measureControlDimensions(scene), /детал/)
  scene.parts.pop()
  const fake = {size: 3, get: id => readback().get(id)}
  assert.throws(() => measureControlDimensions(scene, fake), /детал/)
})

test('посторонние повёрнутые тела сверяются по габаритам формы из B3D', () => {
  const cases = [
    [{shape: 'cylinder', size: [10, 4, 10], rotation: [0, Math.PI / 4, 0]}, [5, 2, 5]],
    [{shape: 'sphere', size: [10, 10, 10], rotation: [Math.PI / 4, 0, 0]}, [5, 5, 5]],
    [{radius: 2, size: [12, 12, 4], rotation: [0, 0, Math.PI / 4]}, [4 * Math.SQRT2 + 2, 4 * Math.SQRT2 + 2, 2]]
  ]
  for (const [properties, halfSize] of cases) {
    const scene = compile(model)
    const center = [100, 100, 10]
    scene.parts.push({id: 'extra', name: 'Декор', material: 'oak', center, ...properties})
    const actual = readback()
    const min = center.map((v, i) => v - halfSize[i])
    const max = center.map((v, i) => v + halfSize[i])
    actual.set('extra', {min, max})
    assert.equal(measureControlDimensions(scene, actual)[0].actualMm, 100)
    min[0] += 1
    assert.throws(() => measureControlDimensions(scene, actual), /границ/i)
  }
})
