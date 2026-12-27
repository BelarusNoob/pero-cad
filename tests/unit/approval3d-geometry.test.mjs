import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs'

const shelf = {
  name: 'Эталон BF-001',
  size: [600, 720, 400],
  cabinets: [{
    id: 'cab', thickness: 16, back: 3, shelfInset: 20,
    sections: [{rows: [{kind: 'open', shelves: 1}]}]
  }]
}

test('Эталон BF-001 сохраняет одинаковые проёмы и отступ полки при изменении ширины', () => {
  const initial = compile(shelf)
  assert.equal(initial.parts.length, 6)
  const board = initial.parts.find(p => p.name === 'Полка')
  assert.deepEqual(board.center, [300, 360, 191.5])
  assert.deepEqual(board.size, [568, 16, 377])
  const wider = compile({...shelf, size: [800, 720, 400]})
  const changed = wider.parts.find(p => p.id === board.id)
  assert.deepEqual(changed.size, [768, 16, 377])
  assert.deepEqual(changed.center, [400, 360, 191.5])
  assert.deepEqual(wider.parts.find(p => p.name === 'Правая боковина').center, [792, 360, 201.5])
})

test('Стол без корпуса допускает круглые опоры, видимый край, локальный декор и свою траекторию', () => {
  const spec = {
    name: 'Стол с выдвижной полкой', size: [1100, 750, 600],
    materials: {mint: {color: '#91bca5', texture: 'plain'}},
    assumptions: ['Диаметр опор принят 40 мм'], questions: ['Уточните радиус края'],
    parts: [
      {id: 'top', name: 'Крышка', min: [0, 720, 0], size: [1100, 30, 600], material: 'oak', radius: 5},
      {id: 'leg', name: 'Опора', center: [80, 360, 80], size: [40, 720, 40], material: 'steel', shape: 'cylinder'},
      {id: 'tray', name: 'Полка', center: [450, 640, 300], size: [500, 18, 290], material: 'oak', motion: 'pull'}
    ],
    motions: [{id: 'pull', name: 'Полка', kind: 'slide', delta: [0, 0, 240]}],
    overrides: {top: {material: 'mint'}}
  }
  const scene = compile(spec)
  assert.deepEqual(scene.parts[0].center, [550, 735, 300])
  assert.equal(scene.parts[0].material, 'mint')
  assert.equal(scene.parts[2].material, 'oak')
  assert.equal(scene.materials.oak.texture, 'wood')
  assert.equal(scene.materials.mint.color, '#91bca5')
  assert.deepEqual(scene.parts.slice(1), spec.parts.slice(1))
  assert.deepEqual(scene.motions, spec.motions)
  assert.deepEqual(scene.assumptions, spec.assumptions)
  assert.deepEqual(scene.questions, spec.questions)
  assert.equal(spec.parts[0].material, 'oak')
  assert.deepEqual(JSON.parse(JSON.stringify(scene)), scene)
})

const chest = {
  name: 'Комод с открытой нишей', size: [1250, 800, 600],
  cabinets: [{
    id: 'cab', size: [1200, 800, 550], origin: [50, 0, 20], plinth: 80, handle: 'none',
    body: 'walnut', front: 'white', inside: 'oak', sections: [
      {width: 800, rows: [{kind: 'drawer', count: 2, travel: 340}, {kind: 'drawer', material: 'black'}]},
      {rows: [{kind: 'panel', height: 240}, {kind: 'open', shelves: 1}]}
    ]
  }]
}

test('В комоде каждый ящик выезжает с четырьмя стенками и дном, соседняя ниша остаётся на месте', () => {
  const {motions, parts} = compile(chest)
  assert.equal(motions.length, 3)
  assert.deepEqual(motions[1].delta, [0, 0, 340])
  const drawer = parts.filter(p => p.motion === motions[1].id)
  assert.equal(drawer.length, 6)
  assert.ok(drawer.some(p => p.name === 'Дно ящика'))
  const face = drawer.find(p => p.name === 'Фасад ящика')
  assert.deepEqual(face.size, [797, 237, 18])
  assert.deepEqual(face.center, [450, 440, 561])
  assert.equal(face.material, 'white')
  assert.equal(parts.find(p => p.motion === motions[2].id && p.name === 'Фасад ящика').material, 'black')
  assert.equal(parts.find(p => p.name === 'Полка').motion, undefined)
  assert.equal(parts.find(p => p.name === 'Цоколь').center[1], 40)
  assert.equal(parts.find(p => p.name === 'Перегородка').center[0], 850)
})

test('Створки отсчитываются от границ фасада, петли и ручки движутся зеркально', () => {
  const sources = {width: 'confirmed', height: 'calculated', depth: 'assumed'}
  const spec = {
    name: 'Шкаф', size: [1100, 2050, 660], dimensionSources: sources,
    cabinets: [{id: 'ward', size: [1000, 2000, 600], origin: [100, 50, 60], gap: 4, handle: 'bar',
      sections: [{rows: [{kind: 'door', hinge: 'pair', shelves: 4, material: 'walnut'}]}]}]
  }
  const scene = compile(spec)
  assert.deepEqual(scene.dimensionSources, sources)
  assert.deepEqual(compile(shelf).dimensionSources, {width: 'assumed', height: 'assumed', depth: 'assumed'})
  assert.deepEqual(scene.motions.map(m => m.angle), [-Math.PI / 2, Math.PI / 2])
  assert.deepEqual(scene.motions.map(m => m.pivot), [[102, 1050, 660], [1098, 1050, 660]])
  for (const {id} of scene.motions) {
    const group = scene.parts.filter(p => p.motion === id)
    assert.equal(group.filter(p => p.role === 'handle').length, 3)
    const door = group.find(p => p.material === 'walnut')
    assert.deepEqual(door.size, [496, 1996, 18])
  }
  assert.equal(scene.parts.filter(p => p.name === 'Полка' && !p.motion).length, 4)
})

test('Проверка отделяет вылет ручек от габарита шкафа и допускает касания деталей', () => {
  const door = compile({name: 'Шкаф', size: [800, 2000, 620], cabinets: [
    {id: 'main', handle: 'bar', sections: [{rows: [{kind: 'door', hinge: 'pair', shelves: 4}]}]}
  ]})
  for (const scene of [door, compile(shelf), compile(chest)]) {
    const report = inspect(scene)
    assert.equal(report.ok, true, report.errors.join('\n'))
    assert.deepEqual(report.errors, [])
  }
  assert.deepEqual(inspect(door).overallSize, [800, 2000, 650])
})

test('При изменении геометрии проверка объясняет, какая деталь вышла за габариты', () => {
  const broken = compile(shelf)
  broken.parts[0].center[1] += 11
  const report = inspect(broken)
  assert.equal(report.ok, false)
  assert.match(report.errors.join(' '), /cab.back.*Y/)
})

test('Промежуточное столкновение выявляется и для петли, и для выдвижения', () => {
  const part = {name: 'Щит', material: 'oak', size: [100, 20, 10]}
  for (const motion of [
    {kind: 'slide', delta: [0, 0, 100]},
    {kind: 'hinge', pivot: [0, 10, 10], angle: -Math.PI / 2}
  ]) {
    const scene = compile({
      name: 'Пробный ход', size: [105, 20, 110],
      parts: [
        {...part, id: 'moving', center: [50, 10, 5], motion: 'open'},
        {...part, id: 'obstacle', center: [55, 10, 55], size: [5, 20, 5]}
      ],
      motions: [{...motion, id: 'open', name: 'Открыть щит'}]
    })
    const report = inspect(scene)
    assert.equal(report.ok, false)
    assert.match(report.errors.join(' '), /moving.*obstacle.*%/)
  }
})

test('Некорректная сцена не обходит проверку размеров, материалов, ID и связей', () => {
  for (const breakIt of [
    s => { s.parts[2].size[2] = 0 },
    s => { s.parts[0].center[1] = NaN },
    s => { s.parts[0].rotation = [0, Infinity, 0] },
    s => { s.parts[1].id = s.parts[0].id },
    s => { s.parts[2].material = 'toString' },
    s => { s.parts[2].motion = 'unknown' },
    s => { s.motions.push({...s.motions[0], id: 'empty'}) },
    s => { s.motions.push(s.motions[0]) },
    s => { s.motions[0].delta = [0, 0, '500'] },
    s => { s.materials.oak.color = 'javascript:void(0)' }
  ]) {
    const scene = compile(chest)
    breakIt(scene)
    const result = inspect(scene)
    assert.equal(result.ok, false, breakIt.toString())
    assert.ok(result.errors.length)
  }
})

test('Описания с невозможным наполнением и ошибочными параметрами отклоняются до вывода', () => {
  for (const patch of [
    {thickness: -1}, {plinth: 720}, {back: 402}, {gap: '3'},
    {sections: [{rows: [{kind: 'open', count: 0}]}]},
    {sections: [{rows: [{kind: 'open', shelves: 50}]}]},
    {sections: [{rows: [{kind: 'drawer', travel: -10}]}]},
    {sections: [{rows: [{kind: 'door', hinge: 'unknown'}]}]},
    {sections: [{rows: [{kind: 'drawer', boxDepth: 600}]}]},
    {sections: [{rows: [{kind: 'drawer', shelves: 2}]}]},
    {sections: [{rows: [{kind: 'door', handle: {type: 'bar', offsetX: 450}}]}]}
  ]) {
    assert.throws(() => compile({...shelf, cabinets: [{...shelf.cabinets[0], ...patch}]}), Error, JSON.stringify(patch))
  }
  assert.throws(() => compile({...shelf, overrides: {typo: {material: 'black'}}}), /typo/)
  assert.throws(() => compile({...shelf, cabinets: [shelf.cabinets[0], shelf.cabinets[0]]}), /cab/)
})

test('Подтверждённый габарит требует обе крайние точки по каждой оси, вылет ручек считается отдельно', () => {
  const door = compile({name: 'Модуль', size: [400, 900, 520], dimensionSources: {depth: 'confirmed'},
    cabinets: [{id: 'm', handle: 'bar', sections: [{rows: [{kind: 'door'}]}]}]})
  const report = inspect(door)
  assert.equal(report.ok, true)
  assert.deepEqual(report.bodySize, [400, 900, 520])
  assert.deepEqual(report.overallSize, [400, 900, 550])
  assert.equal(report.steps, 90)
  for (const [i, field] of ['width', 'height', 'depth'].entries()) {
    const bad = structuredClone(door)
    bad.dimensionSources[field] = 'confirmed'
    bad.size[i] += 30
    if (i === 1) bad.parts.forEach(p => { p.center[1] += 30 })
    const check = inspect(bad)
    assert.equal(check.ok, false)
    assert.ok(check.errors.some(e => e.includes('XYZ'[i])))
  }
})

test('Столешница с вырезом сохраняет ракурс, стойка может занимать вырез, накладка следует за готовым ящиком', () => {
  const view = {azimuth: -0.5, elevation: 0.3}
  const top = {id: 'desk', name: 'Столешница', material: 'walnut', shape: 'prism',
    min: [0, 620, 0], size: [1100, 30, 600],
    outline: [[-550,-300],[550,-300],[550,0],[100,0],[100,300],[-550,300]]}
  const spec = {name: 'Рабочее место', size: [1100, 650, 600], view,
    cabinets: [{id: 'box', size: [450, 620, 500], sections: [{rows: [{kind: 'drawer', count: 3}]}]}],
    parts: [
      top,
      {id: 'post', name: 'Стойка', min: [1000, 0, 400], size: [50, 650, 50], material: 'black'},
      {id: 'trim', name: 'Накладка', min: [100, 100, 500], size: [200, 15, 4], material: 'steel', motion: 'box.s1.r1'}
    ]}
  const scene = compile(spec)
  assert.deepEqual(scene.view, view)
  assert.equal(scene.parts.find(p => p.id === 'trim').motion, scene.motions[0].id)
  const report = inspect(scene)
  assert.equal(report.ok, true, report.errors.join('\n'))
  assert.ok(!report.warnings.some(w => w.includes('post')))
  for (const outline of [
    [[-550, -300], [550, 300], [550,-300], [-550,300]],
    [[-550,-300], [350,-300], [350,300]]
  ]) {
    assert.throws(() => compile({...spec, parts: [{...top, outline}]}), /desk|outline/)
  }
  assert.throws(() => compile({...spec, view: {azimuth: 60, elevation: 45}}), /view/)
})

test('Развёртка повторов ограничена и для ряда, и для всего изделия', () => {
  const cabinets = count => [{id: 'main', sections: [
    {rows: [{kind: 'drawer', count}]}, {rows: [{kind: 'drawer', count}]}
  ]}]
  assert.throws(() => compile({...shelf, cabinets: cabinets(1e9)}), /count/)
  assert.throws(() => compile({...shelf, size: [800, 20000, 450], cabinets: cabinets(100)}), /детал/)
})

test('Пример из MODEL.md открывает каждый ящик и дверцу без замечаний', async () => {
  const {readFile} = await import('node:fs/promises')
  const md = await readFile(new URL('../../scripts/approval3d/MODEL.md', import.meta.url), 'utf8')
  const spec = JSON.parse(md.split('```json')[1].split('```')[0])
  const model = compile(spec)
  assert.equal(model.motions.length, 3)
  const report = inspect(model)
  assert.deepEqual(report.warnings, [])
  assert.deepEqual(report.errors, [])
})

test('Цоколь поддерживает обе боковины по глубине и имеет отступ от фасада', () => {
  const spec = structuredClone(chest)
  Object.assign(spec.cabinets[0], {plinthInset: 75, plinthMaterial: 'black'})
  const scene = compile(spec)
  const plinth = scene.parts.filter(p => p.center[1] < 80)
  assert.equal(plinth.length, 4)
  assert.ok(plinth.every(p => p.material === 'black'))
  assert.equal(Math.max(...plinth.map(p => p.center[2] + p.size[2] / 2)), 475)
  assert.equal(inspect(scene).ok, true)
})

test('Несколько дверей в разных секциях различимы по названию, горизонтальная ручка остаётся на фасаде', () => {
  const section = {rows: [{kind: 'door', hinge: 'left'}]}
  const scene = compile({name: 'Шкаф', size: [800, 1700, 500], cabinets: [
    {id: 'main', handle: {type: 'bar', width: 128, vertical: false}, sections: [section, section]}
  ]})
  assert.notEqual(scene.motions[0].name, scene.motions[1].name)
  assert.ok(scene.parts.find(p => p.id === 'main.s1.r1.handle').center[0] <= 334.5)
  assert.equal(inspect(scene).ok, true)
})
