import test from 'node:test'
import assert from 'node:assert/strict'
import { Vector3 } from 'three'
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs'
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs'

const desk = {perpendicular: true, pedestal: 'left', support: 'splayed', rail: true,
  topInset: 120, pedestalWidth: 450, pedestalHeight: 610, topDepth: 730, thickness: 32}
const columns = [{type: 'drawers', count: 2}, {type: 'open', count: 3}, {type: 'pair', weight: 2}]
const input = {kind: 'desk', name: 'Рабочий стол', size: [1780, 765, 1430], desk,
  dimensionSources: {width: 'confirmed', height: 'confirmed', depth: 'confirmed'},
  bands: [{columns}], colors: {base: '#353840', top: '#cda571'}, wood: ['top'], handle: 'bar'}

function checked(recipe) {
  const scene = compile(JSON.parse(JSON.stringify(recipeSpec(recipe))))
  const {errors, warnings, overallSize} = inspect(scene)
  assert.deepEqual(errors, [])
  assert.deepEqual(warnings, [])
  assert.deepEqual(overallSize.map(x => Math.round(x * 100) / 100), recipe.size)
  return scene
}

for (const pedestal of ['left', 'right']) {
  const left = pedestal === 'left'
  const sign = left ? 1 : -1
  test('тумба вдоль бока ' + pedestal + ' с поворотом фасадов, ручек и осей', () => {
    const scene = checked({...input, desk: {...desk, pedestal}, base: 'plinth', frame: true})
    const part = id => scene.parts.find(p => p.id === id)
    const top = part('top')
    assert.deepEqual(top.size, [1660, 32, 730])
    assert.deepEqual(top.center, [left ? 950 : 830, 749, 365])
    assert.ok(!top.outline)
    const riser = part(pedestal + '.riser')
    assert.equal(riser.center[1] - riser.size[1] / 2, 610)
    assert.equal(riser.center[1] + riser.size[1] / 2, 733)
    assert.equal(part('rail').center[1] + part('rail').size[1] / 2, 733)
    assert.equal(scene.materials.top.texture, 'wood')
    assert.equal(scene.materials.base.color, '#353840')
    const slides = scene.motions.filter(m => m.kind === 'slide')
    const hinges = scene.motions.filter(m => m.kind === 'hinge')
    assert.equal(slides.length, 2)
    assert.equal(hinges.length, 2)
    assert.equal(scene.parts.filter(p => p.name === 'Полка').length, 2)
    const drawer = part(slides[0].id + '.face')
    const door = part(hinges[0].id + '.face')
    assert.ok(sign * (drawer.center[2] - door.center[2]) > 0)
    for (const slide of slides) {
      assert.ok(slide.delta[0] * sign > 250)
      assert.deepEqual(slide.delta.slice(1), [0, 0])
      assert.equal(scene.parts.filter(p => p.motion === slide.id).length, 13)
    }
    for (const hinge of hinges) {
      const face = part(hinge.id + '.face')
      assert.equal(hinge.pivot[0], left ? 450 : 1330)
      const offset = new Vector3(...face.center).sub(new Vector3(...hinge.pivot))
      assert.ok(offset.applyAxisAngle(new Vector3(0, 1, 0), hinge.angle).x * sign > 120)
      assert.ok((part(hinge.id + '.handle').center[0] - face.center[0]) * sign > 20)
    }
    const support = scene.parts.filter(p => p.id.startsWith(left ? 'right.' : 'left.'))
    assert.equal(support.filter(p => p.shape === 'prism').length, 4)
    assert.equal(support.filter(p => p.name === 'Узел опоры').length, 1)
    assert.ok(support.every(p => scene.materials[p.material].texture === 'metal'))
  })

  test('царга не мешает задней дверце и ящикам на стороне ' + pedestal, () => {
    for (const support of ['panel', 'metal', 'legs', 'splayed']) {
      const row = [{type: left ? 'right' : 'left'}, {type: 'panel'}, {type: 'drawers', count: 3}]
      const scene = checked({...input, size: [1950, 800, 1700], base: 'tapered', sideFrame: true, handleAt: 'top',
        ornament: 'diamond', bands: [{columns: left ? row.reverse() : row}],
        desk: {...desk, pedestal, support, topDepth: 860, pedestalWidth: 530, pedestalHeight: 705}})
      const door = scene.motions.find(m => m.kind === 'hinge')
      assert.ok(Math.abs(door.angle) > 1.4 && Math.abs(door.angle) < Math.PI / 2)
      // Контроль чувствительности проверки. Без ограничения ручка задевает царгу.
      door.angle = Math.sign(door.angle) * Math.PI / 2
      assert.ok(inspect(scene).errors.some(e => e.includes('rail') && e.includes('handle')))
    }
  })

  test('свободная внешняя створка спереди открывается на 90 градусов ' + pedestal, () => {
    const row = [{type: left ? 'left' : 'right'}, {type: 'panel'}, {type: 'drawers', count: 2}]
    const scene = checked({...input, bands: [{columns: left ? row : row.reverse()}], desk: {...desk, pedestal}})
    const door = scene.motions.find(m => m.kind === 'hinge')
    assert.equal(Math.abs(door.angle), Math.PI / 2)
  })
}

test('короткая запись, несколько полос и разветвлённые опоры без тумбы', () => {
  checked({...input, desk: {perpendicular: true, pedestal: 'right', support: 'legs'},
    bands: [{columns: [{type: 'drawers', count: 2}]}, {columns: [{type: 'open'}]}]})
  checked({...input, size: [1360, 720, 660], desk: {support: 'splayed', rail: true}, bands: []})
})

test('несовместимые размеры и форма тумбы отклоняются до сборки', () => {
  for (const override of [{perpendicular: false}, {pedestal: 'none'}, {pedestal: 'both'}, {support: 'none'},
    {wing: 'left'}, {wingWidth: 300}, {bevel: 20}, {outerBevel: 20}, {topDepth: 1430},
    {topDepth: 1500}, {topDepth: 90}, {topInset: 445}, {pedestalWidth: 1780}, {pedestalHeight: 733}]) {
    assert.throws(() => recipeSpec({...input, desk: {...desk, ...override}}), /desk\./)
  }
  for (const override of [{frontDepth: 600}, {depthToBody: true}, {depthToFront: true}, {top: 'overhang'}]) {
    assert.throws(() => recipeSpec({...input, ...override}), /тумб/)
  }
})
