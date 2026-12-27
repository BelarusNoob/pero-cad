import test from 'node:test'
import assert from 'node:assert/strict'
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs'
import { compile, inspect } from '../../scripts/approval3d/geometry.mjs'

const drawers = {type: 'drawers', count: 2}
const basic = {name: 'Комод', kind: 'case', size: [1100, 900, 520], bands: [{columns: [drawers]}],
  dimensionSources: {width: 'confirmed', height: 'confirmed', depth: 'confirmed'}}
const desk = {pedestal: 'left', support: 'panel', pedestalWidth: 420, thickness: 33, rail: true}
const table = {...basic, kind: 'desk', size: [1620, 760, 720], colors: {base: '#36363A'}, desk}
const part = (scene, id) => scene.parts.find(p => p.id === id)
const buttons = scene => scene.parts.filter(p => p.role === 'handle' && p.id.endsWith('.handle'))
const upper = p => p.center[1] + p.size[1] / 2
const lower = p => p.center[1] - p.size[1] / 2

function checked(input) {
  const scene = compile(JSON.parse(JSON.stringify(recipeSpec(input))))
  const {errors, warnings, overallSize} = inspect(scene)
  assert.deepEqual(errors, [])
  assert.deepEqual(warnings, [])
  assert.deepEqual(overallSize.map(x => Math.round(x * 100) / 100), input.size)
  return scene
}

test('низкие тумбы прямого стола имеют собственные крышки и проставки в цвет опор', () => {
  for (const pedestal of ['left', 'right', 'both']) {
    const scene = checked({...table, base: 'plinth', top: 'overhang', frame: true, handle: 'bar', frontDepth: 610,
      desk: {...desk, pedestal, support: pedestal === 'both' ? 'none' : 'metal', pedestalHeight: 605}})
    assert.equal(scene.motions.length, pedestal === 'both' ? 4 : 2)
    assert.ok(scene.motions.every(m => m.kind === 'slide' && m.delta[2] > 350))
    assert.ok(!scene.parts.some(p => p.id.endsWith('.lid')))
    for (const side of ['left', 'right']) {
      const cap = part(scene, side + '.cap')
      if (pedestal !== 'both' && side !== pedestal) {
        assert.equal(cap, undefined)
        continue
      }
      const spacer = part(scene, side + '.spacer')
      assert.equal(scene.materials[spacer.material].color, '#36363A')
      assert.equal(spacer.center[0], side === 'left' ? 228 : 1392)
      assert.equal(cap.center[0], spacer.center[0])
      assert.equal(cap.size[2], 610)
      assert.equal(upper(part(scene, side + '.b1.top')), lower(cap))
      assert.equal(upper(cap), 605)
      assert.equal(lower(spacer), upper(cap))
      assert.equal(upper(spacer), lower(part(scene, 'top')))
    }
  }
})

test('полная высота сохраняет прежнюю сборку, невозможная высота и крыло отклоняются', () => {
  assert.deepEqual(recipeSpec({...table, desk: {...desk, pedestalHeight: 727}}), recipeSpec(table))
  for (const override of [{pedestalHeight: 730}, {pedestalHeight: 725}, {pedestalHeight: 45},
    {pedestal: 'none'}, {topInset: 20}, {wing: 'left', wingWidth: 490, topDepth: 470}]) {
    assert.throws(() => recipeSpec({...table, desk: {...desk, pedestalHeight: 580, ...override}}), /desk\./)
  }
})

test('полоса переопределяет общую отделку, секция переопределяет полосу, рама движется с фасадом', () => {
  const scene = checked({...basic, handle: 'bar', handleAt: 'bottom', colors: {front: '#887766'}, wood: ['front'],
    frontDepth: 492, bands: [
      {colors: {front: '#334455'}, frame: true, ornament: 'diamond', handle: 'knob', handleAt: 'top',
        columns: [{type: 'left'}, {...drawers, frame: false, ornament: 'none', handle: 'bar', handleAt: 'center'}]},
      {frontWood: false, columns: [{type: 'pair'}]},
      {columns: [{type: 'panel'}]}
    ]})
  const first = 'unit.b1.s1.r1'
  const face = part(scene, first + '.face')
  assert.deepEqual(scene.materials[face.material], {color: '#334455', texture: 'wood'})
  const group = scene.parts.filter(p => p.motion === first && p.role !== 'handle')
  assert.equal(group.length, 6)
  assert.ok(group.every(p => p.material === face.material))
  assert.ok(part(scene, first + '.handle').center[1] > face.center[1])
  assert.equal(scene.motions.find(m => m.id === first).pivot[2], 492)
  const drawer = 'unit.b1.s2.r1'
  assert.equal(part(scene, drawer + '.handle').center[1], part(scene, drawer + '.face').center[1])
  assert.equal(part(scene, drawer + '.handle').name, 'Ручка-скоба')
  assert.equal(scene.parts.filter(p => p.motion === drawer && p.material === face.material).length, 1)
  const second = 'unit.b2.s1.r1.left'
  assert.deepEqual(scene.materials[part(scene, second + '.face').material], {color: '#887766', texture: 'plain'})
  assert.ok(part(scene, second + '.handle').center[1] < part(scene, second + '.face').center[1])
  assert.equal(part(scene, 'unit.b3.s1.r1.face').material, 'front')
  assert.deepEqual(scene.materials.front, {color: '#887766', texture: 'wood'})
})

test('две кнопки на каждом ящике имеют одну ось движения и считаются отдельно от оснований', () => {
  for (const scope of ['all', 'band', 'column']) {
    const twin = at => scope === at ? {handleCount: 2} : {}
    const scene = checked({...basic, handle: 'knob', ...twin('all'), frontDepth: 492,
      bands: [{...twin('band'), colors: {front: '#a66F39'}, frontWood: true, frame: true,
        columns: [{...drawers, ...twin('column')}, {type: 'drawers', handleCount: 1}]}]})
    assert.equal(scene.motions.length, 3)
    assert.equal(buttons(scene).length, 5)
    for (const m of scene.motions) {
      const knobs = buttons(scene).filter(p => p.motion === m.id)
      assert.equal(knobs.length, m.id.includes('.s1.') ? 2 : 1)
      assert.ok(knobs.every(p => p.shape === 'sphere' && part(scene, p.id + '.stem').motion === m.id))
      const face = part(scene, m.id + '.face')
      assert.equal(scene.materials[face.material].texture, 'wood')
      assert.equal((knobs[0].center[0] + knobs.at(-1).center[0]) / 2, face.center[0])
    }
  }
  assert.equal(buttons(checked({...basic, handle: 'knob'})).length, 2)
})

test('ошибки оформления полосы и несовместимые количества ручек не игнорируются', () => {
  for (const item of [{colors: {front: '#bad'}}, {colors: {Front: '#123456'}}, {colors: {body: '#123456'}},
    {colors: JSON.parse('{"front":"#123456","__proto__":{}}')}, {frontWood: 1}, {wood: ['front']},
    {handleCount: 3}, {handleCount: 2, handle: 'bar'}, {handleCount: 2, columns: [{type: 'left'}]},
    {columns: [{type: 'pair', handleCount: 2}]}, {columns: [{type: 'panel', handleCount: 2}]}]) {
    assert.throws(() => recipeSpec({...basic, handle: 'knob', bands: [{columns: [drawers], ...item}]}),
      /bands|handleCount/)
  }
})
