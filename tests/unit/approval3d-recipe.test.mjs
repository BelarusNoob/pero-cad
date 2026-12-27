import test from 'node:test'
import assert from 'node:assert/strict'
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs'
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs'
import { parseSpec } from '../../scripts/approval3d/geometry-schema.mjs'

const confirmed = {width: 'confirmed', height: 'confirmed', depth: 'confirmed'}
const basic = {kind: 'case', name: 'Шкаф', size: [1200, 1000, 460], top: 'none', dimensionSources: confirmed}
const row = (...columns) => ({weight: 1, columns})
const column = (type, count, weight = 1) => ({weight, type, count})

function checked(input) {
  const spec = JSON.parse(JSON.stringify(recipeSpec(input)))
  const scene = compile(parseSpec(spec))
  const report = inspect(scene)
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.warnings, [])
  if (!input.depthToFront) assert.deepEqual(report.overallSize.map(x => Math.round(x * 100) / 100), input.size)
  return scene
}

test('горизонтальные зоны задают фасады сверху вниз и проёмы слева направо', () => {
  const scene = checked({...basic, bands: [
    row(column('drawers', 2, 2), column('open', 3)),
    {weight: 3, columns: [column('pair', 1)]}
  ]})
  const faces = scene.parts.filter(p => p.id.endsWith('.face'))
  assert.deepEqual(faces.map(p => p.center.slice(0, 2)).sort((a, b) => b[1] - a[1]), [
    [400, 937.5], [400, 812.5], [300, 375], [900, 375]
  ])
  assert.equal(scene.parts.filter(p => p.name === 'Полка').length, 3)
  assert.equal(scene.motions.filter(m => m.kind === 'hinge').length, 2)
  const drawers = scene.motions.filter(m => m.kind === 'slide')
  assert.equal(drawers.length, 2)
  for (const drawer of drawers) {
    assert.equal(scene.parts.filter(p => p.motion === drawer.id).length, 6)
    assert.ok(drawer.delta[2] > 300)
  }
})

test('крышка, боковые рамки и декоративные планки не мешают открыванию', () => {
  const view = {azimuth: 0.1, elevation: 0.4}
  const scene = checked({...basic, top: 'overhang', frame: true, ornament: 'diamond', sideFrame: true,
    colors: {body: '#cabb88', front: '#fafaff', top: '#663300'}, wood: ['body', 'top'],
    assumptions: ['Допущение'], questions: ['Высоту подтвердите?'], view,
    bands: [row(column('left', 2), column('drawers', 4), column('right', 0))]})
  assert.deepEqual(scene.view, view)
  assert.deepEqual(scene.questions, ['Высоту подтвердите?'])
  assert.deepEqual(scene.assumptions, ['Допущение'])
  assert.equal(scene.materials.top.texture, 'wood')
  assert.equal(scene.materials.front.texture, 'plain')
  assert.equal(scene.materials.body.color, '#cabb88')
  assert.equal(scene.parts.filter(p => p.material === 'top').length, 1)
  assert.equal(scene.parts.filter(p => !p.motion && p.id.includes('.frame.')).length, 8)
  for (const {id} of scene.motions) {
    const group = scene.parts.filter(p => p.motion === id)
    assert.equal(group.filter(p => p.id.includes('.frame.')).length, 4)
    assert.equal(group.filter(p => p.name.includes('Ромб')).length, 1)
    assert.ok(group.some(p => p.id.endsWith('.face') && p.material === 'front'))
  }
})

test('полная глубина включает выступающие ручки, глубина корпуса хранится отдельно', () => {
  for (const handle of ['bar', 'knob', 'edge', 'inset']) {
    const input = {...basic, frame: true, ornament: 'diamond', handle, top: 'flush',
      bands: [row(column('left'), column('drawers', 4), {...column('right'), handleAt: 'top'})]}
    const scene = checked(input)
    const report = inspect(scene)
    assert.equal(scene.dimensionSources.depth, 'calculated')
    assert.ok(report.bodySize[2] < 460)
    if (handle === 'bar') assert.equal(report.bodySize[2], 430)
    for (const {id} of scene.motions) assert.ok(scene.parts.some(p => p.motion === id && p.role === 'handle'))
  }
  const exact = checked({...basic, handle: 'bar', depthToFront: true, bands: [row(column('drawers', 2))]})
  assert.deepEqual(inspect(exact).overallSize, [1200, 1000, 490])
  assert.equal(exact.dimensionSources.depth, 'confirmed')
})

test('ошибки признаков, малый проём и превышение лимитов отклоняются до отправки сцены', () => {
  const panel = {...basic, bands: [row(column('panel'))]}
  assert.throws(() => recipeSpec({...panel, secret: 'лишнее'}), /secret/)
  assert.throws(() => recipeSpec({...panel, bands: [row(column('open', 0))]}), /count/)
  assert.throws(() => recipeSpec({...panel, bands: [row(column('door'))]}), /type/)
  assert.throws(() => recipeSpec({...panel, bands: [row(column('open', 1, -3))]}), /weight/)
  assert.throws(() => recipeSpec({...panel, bands: [row(column('open', 70))]}), /проём/)
  assert.throws(() => recipeSpec({...panel, bands: [row(column('drawers', 33))]}), /32/)
  const dense = row(...Array.from({length: 10}, () => column('open', 52)))
  assert.throws(() => recipeSpec({...panel, size: [2200, 2500, 400], bands: [dense]}), /512/)
})

test('четыре опоры либо цоколь занимают заданную высоту в габарите комода', () => {
  for (const base of ['plinth', 'feet', 'tapered']) {
    const scene = checked({...basic, base, baseHeight: 125, handle: 'knob',
      bands: [row(column('drawers', 3), column('panel'))]})
    const parts = scene.parts.filter(p => p.material === 'base')
    assert.equal(parts.length, 4)
    for (const p of parts) {
      assert.equal(p.center[1], 62.5)
      if (base === 'tapered') {
        assert.equal(p.shape, 'prism')
        const [a, b, c, d] = p.outline
        assert.ok(Math.abs(a[0] - b[0]) < Math.abs(c[0] - d[0]))
      }
    }
    assert.equal(scene.parts.find(p => p.name === 'Глухой фасад').motion, undefined)
  }
})

test('стол с тумбами и опорами сохраняет общие размеры и свободный ход ящиков', () => {
  for (const [pedestal, support, count] of [['left', 'panel', 2], ['right', 'legs', 2], ['both', 'none', 4], ['none', 'metal', 0]]) {
    const scene = checked({...basic, kind: 'desk', size: [1580, 770, 650],
      desk: {pedestal, support, thickness: 32, pedestalWidth: 430, rail: true},
      bands: count ? [row(column('drawers', 2))] : [], handle: 'edge'})
    assert.equal(scene.motions.length, count)
    assert.deepEqual(scene.parts.find(p => p.name === 'Столешница').size, [1580, 32, 650])
    assert.equal(scene.parts.filter(p => p.name === 'Царга').length, 1)
    if (count) {
      const first = scene.parts.find(p => p.id.endsWith('.face'))
      assert.equal(first.center[0], pedestal === 'right' ? 1365 : 215)
    }
  }
  const console = checked({...basic, kind: 'desk', size: [1100, 32, 400], desk: {pedestal: 'none', support: 'none'}})
  assert.equal(console.parts.length, 1)
})

test('левая и правая столешницы зеркальны, со скошенными углами у выреза и торца', () => {
  for (const wing of ['left', 'right']) {
    const scene = checked({...basic, kind: 'desk', size: [1710, 750, 1140], handle: 'bar', frame: true,
      desk: {wing, topDepth: 640, wingWidth: 560, bevel: 90, outerBevel: 90, support: 'metal', pedestal: wing},
      bands: [row(column('open')), {...row(column('drawers', 2)), weight: 2}]})
    const top = scene.parts.find(p => p.name === 'Столешница')
    assert.equal(top.shape, 'prism')
    assert.deepEqual(top.outline.map(([x, z]) => [855 + (wing === 'left' ? x : -x), 570 + z])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]), [
      [0, 0], [0, 1140], [470, 1140], [560, 730], [560, 1050], [650, 640], [1710, 0], [1710, 640]
    ])
    assert.ok(scene.parts.find(p => p.id.endsWith('.face')).center[2] > 900)
  }
})

test('слишком много проёмов отклоняются единым лимитом до построения деталей', () => {
  const dense = row(...Array.from({length: 12}, () => column('open', 100)))
  assert.throws(() => recipeSpec({...basic, size: [2200, 3400, 400], bands: [dense]}), /512/)
})

test('ручки соседних секций и кромки узких парных створок не сталкиваются при открывании', () => {
  for (const handle of ['bar', 'knob', 'edge', 'inset']) {
    const scene = checked({...basic, size: [990, 900, 450], frame: true, handle, sideFrame: true,
      bands: [row(column('pair'), column('pair'), column('drawers', 3))]})
    for (const m of scene.motions.filter(m => m.kind === 'hinge')) {
      assert.ok(Math.abs(m.angle) > Math.PI / 3)
    }
  }
})

test('стол без тумб и опор не превращается в плиту высотой от пола', () => {
  const input = {...basic, kind: 'desk', size: [1500, 760, 700], desk: {}, bands: []}
  assert.throws(() => recipeSpec(input), /толщин/)
  assert.throws(() => recipeSpec({...input, desk: {thickness: 36}}), /толщин/)
  const scene = checked({...input, size: [1500, 36, 700], desk: {thickness: 36}})
  assert.equal(scene.parts.length, 1)
  assert.deepEqual(scene.parts[0].size, [1500, 36, 700])
})

test('глухая панель не теряет явно заданное число щитов или ручку', () => {
  const panel = properties => ({...basic, bands: [row({...column('panel'), ...properties})]})
  assert.throws(() => recipeSpec(panel({count: 3, handle: 'bar'})), /count|handle/)
  assert.throws(() => recipeSpec(panel({count: 2})), /count/)
  assert.throws(() => recipeSpec(panel({handle: 'knob'})), /handle/)
  assert.equal(checked(panel({count: 1, handle: 'none'})).motions.length, 0)
})

function frontPlane(scene) {
  return Math.max(...scene.parts.filter(p => p.material === 'front').map(p => p.center[2] + p.size[2] / 2))
}

test('замер до лицевой поверхности сохраняется при свесе, рамках и ручках у тумбы и стола', () => {
  const input = {...basic, size: [1160, 770, 435], top: 'overhang', depthToFront: true, bands: [row(column('left'))]}
  const unit = checked(input)
  assert.equal(frontPlane(unit), 435)
  assert.equal(inspect(unit).overallSize[2], 449)
  assert.equal(unit.dimensionSources.depth, 'calculated')
  const desk = checked({...input, kind: 'desk', desk: {pedestal: 'left', support: 'panel'},
    top: 'flush', size: [1160, 770, 600], handle: 'bar', frame: true})
  assert.equal(frontPlane(desk), 600)
  assert.equal(inspect(desk).overallSize[2], 630)
  assert.throws(() => recipeSpec({...input, bands: [row(column('open'))]}), /фасад/)
})

test('два независимых замера проверяются по фронтам и полному габариту с ручками', () => {
  const input = {...basic, size: [1160, 770, 467], top: 'overhang', frontDepth: 435, bands: [row(column('left'))]}
  assert.equal(frontPlane(checked(input)), 435)
  assert.equal(frontPlane(checked({...input, frontDepth: 437, handle: 'bar'})), 437)
  assert.throws(() => recipeSpec({...input, depthToFront: true}), /frontDepth/)
  assert.throws(() => recipeSpec({...input, frontDepth: 445, handle: 'bar'}), /глубин/)
  assert.throws(() => recipeSpec({...input, top: 'flush'}), /глубин/)
  const desk = {...input, kind: 'desk', size: [1550, 780, 1080], frontDepth: 540, frame: true, handle: 'bar',
    desk: {wing: 'left', topDepth: 622, wingWidth: 450, pedestal: 'right', support: 'panel'}}
  assert.equal(frontPlane(checked(desk)), 540)
  assert.throws(() => recipeSpec({...desk, frontDepth: 1060}), /глубин/)
})

test('скос до конца крыла оставляет всю ширину торца, внешний срез независим', () => {
  for (const wing of ['left', 'right']) {
    const input = {...basic, kind: 'desk', size: [1490, 760, 1170], bands: [row(column('open'))],
      desk: {wing, topDepth: 620, wingWidth: 470, bevel: 550, pedestal: 'both', pedestalWidth: 470}}
    const scene = checked(input)
    const points = scene.parts.find(p => p.name === 'Столешница').outline
    const front = points.filter(([, z]) => z === 585).map(([x]) => x)
    assert.equal(front.length, 2)
    assert.equal(Math.abs(front[1] - front[0]), 470)
    const separate = checked({...input, desk: {...input.desk, bevel: 0, outerBevel: 50}})
    const end = separate.parts.find(p => p.name === 'Столешница').outline.filter(([, z]) => z === 585)
    assert.equal(Math.abs(end[1][0] - end[0][0]), 420)
    assert.throws(() => recipeSpec({...input, desk: {...input.desk, outerBevel: 1}}), /скос/)
  }
})

test('ромбы ставятся на выбранную створку, боковины или неподвижные угловые стойки', () => {
  const input = {...basic, sideFrame: true, frame: true, handle: 'knob', sideOrnament: 'diamond',
    cornerOrnament: 'diamond', bands: [row({...column('left'), ornament: 'diamond'}, column('right'))]}
  const scene = checked(input)
  const ornaments = scene.parts.filter(p => p.name.includes('Ромб'))
  assert.equal(ornaments.filter(p => p.motion).length, 1)
  assert.equal(ornaments.find(p => p.motion).motion, scene.motions.find(m => m.angle < 0).id)
  const side = ornaments.filter(p => !p.motion && p.name.includes('боковин'))
  assert.equal(side.length, 2)
  assert.equal(Math.min(...side.map(p => p.center[0] - p.size[0] / 2)), 0)
  assert.equal(Math.max(...side.map(p => p.center[0] + p.size[0] / 2)), 1200)
  assert.equal(ornaments.filter(p => !p.motion && p.name.includes('стойк')).length, 2)
  const flat = checked({...input, sideFrame: false, cornerOrnament: 'none', ornament: 'diamond',
    bands: [row({...column('drawers', 2), ornament: 'none'}, column('panel'))]})
  assert.equal(flat.parts.filter(p => p.motion && p.name.includes('Ромб')).length, 0)
  assert.equal(flat.parts.filter(p => p.name.includes('Ромб')).length, 3)
})

test('замер без ручек относится к крышке при свесе и допускает отдельный размер до фасада', () => {
  const input = {...basic, top: 'overhang', depthToBody: true, handle: 'bar', bands: [row(column('left'))]}
  for (const [properties, depth, overall] of [[{}, 446, 476], [{frontDepth: 440}, 440, 470],
    [{kind: 'desk', desk: {pedestal: 'left', support: 'none'}}, 442, 472]]) {
    const scene = compile(recipeSpec({...input, ...properties}))
    const report = inspect(scene)
    assert.deepEqual(report.errors, [])
    assert.deepEqual(report.warnings, [])
    assert.equal(report.bodySize[2], 460)
    assert.equal(report.overallSize[2], overall)
    assert.equal(frontPlane(scene), depth)
    assert.equal(scene.dimensionSources.depth, 'confirmed')
  }
  assert.throws(() => recipeSpec({...input, depthToFront: true}), /depthToBody/)
  assert.throws(() => recipeSpec({...input, frontDepth: 462}), /глубин/)
})

test('ручки у нижней кромки навесного шкафа зеркальны верхним и открываются с фасадами', () => {
  for (const handle of ['edge', 'bar', 'knob', 'inset']) {
    const input = {...basic, size: [1260, 690, 390], handle, frame: true, ornament: 'diamond',
      bands: [row(column('pair'), column('drawers', 2))]}
    const high = checked({...input, handleAt: 'top'})
    const low = checked({...input, handleAt: 'bottom'})
    assert.deepEqual(low.motions, high.motions)
    for (const {id} of low.motions) {
      const face = low.parts.find(p => p.id === id + '.face')
      const lower = low.parts.find(p => p.id === id + '.handle')
      const upper = high.parts.find(p => p.id === id + '.handle')
      assert.equal(lower.motion, id)
      assert.ok(lower.center[1] < face.center[1])
      assert.equal(lower.center[1] + upper.center[1], 2 * face.center[1])
      for (const axis of [0, 2]) assert.equal(lower.center[axis], upper.center[axis])
      if (handle === 'edge') {
        const lip = low.parts.find(p => p.id === id + '.handle.lip')
        assert.equal(lip.motion, id)
        assert.equal(lip.center[1], lower.center[1] + 4)
        assert.equal(high.parts.find(p => p.id === lip.id).center[1], upper.center[1] - 4)
      }
    }
  }
})

test('положение ручки в зоне имеет приоритет, прежняя профильная ручка остаётся сверху', () => {
  const input = {...basic, handle: 'edge', bands: [row(column('left'), {...column('right'), handle: 'knob', handleAt: 'center'})]}
  const original = checked(input)
  const bottom = checked({...input, handleAt: 'top', bands: [row({...column('left'), handleAt: 'bottom'}, input.bands[0].columns[1])]})
  const heights = scene => scene.parts.filter(p => p.id.endsWith('.handle')).map(p => p.center[1])
  assert.deepEqual(heights(original), [971.5, 500])
  assert.deepEqual(heights(bottom), [28.5, 500])
})

test('две тумбы занимают обе стороны стола, отдельная опора требует свободной стороны', () => {
  const input = {...basic, kind: 'desk', size: [1570, 750, 640], bands: [row(column('left'))],
    desk: {pedestal: 'both', pedestalWidth: 410, rail: true}}
  for (const support of ['panel', 'metal', 'legs']) {
    assert.throws(() => recipeSpec({...input, desk: {...input.desk, support}}), /desk\.support.*desk\.pedestal/)
  }
  const both = checked({...input, desk: {...input.desk, support: 'none'}})
  assert.deepEqual(both, checked(input))
  assert.equal(both.parts.filter(p => p.name === 'Царга').length, 1)
  assert.deepEqual(both.parts.filter(p => p.id.endsWith('.face')).map(p => p.center[0]), [205, 1365])
  const single = checked({...input, desk: {...input.desk, pedestal: 'left', support: 'panel'}})
  assert.equal(single.parts.filter(p => p.name === 'Опора из плиты').length, 1)
})
