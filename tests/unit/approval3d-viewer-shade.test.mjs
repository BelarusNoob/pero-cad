import test from 'node:test'
import assert from 'node:assert/strict'
import { Box3, Color, Vector3 } from 'three'
import { splayed } from '../../scripts/approval3d/recipe-return.mjs'
import { floorFootprint, partFactory } from '../../scripts/approval3d/viewer-materials.mjs'

const materials = {base: {color: '#414141', texture: 'plain'}}

for (const side of ['left', 'right']) {
  test('тень у пола ограничена нижними срезами наклонной опоры ' + side, () => {
    const spec = {materials: {...materials}, parts: []}
    splayed(spec, side, 0, 700, 720)
    const make = partFactory(spec.materials)
    const legs = spec.parts.filter(p => p.id.includes('.lower.'))
    assert.equal(legs.length, 2)
    for (const part of legs) {
      const bounds = floorFootprint(make(part))
      const size = bounds.getSize(new Vector3())
      const center = bounds.getCenter(new Vector3())
      assert.ok(size.x > 18 && size.x < 32 && size.z > 18 && size.z < 32)
      assert.ok(Math.abs(bounds.min.y) < 0.001)
      assert.ok(Math.abs(center.x - (side === 'left' ? 44 : 160)) < 0.001)
      assert.ok(Math.abs(center.z - (part.id.endsWith('.front') ? 672 : 48)) < 0.001)
    }
  })
}

test('повёрнутый цоколь и прямые ножки сохраняют прежнюю проекцию', () => {
  const make = partFactory(materials)
  for (const part of [
    {size: [900, 45, 18], rotation: [0, Math.PI / 2, 0]},
    {size: [40, 100, 40]},
    {size: [50, 80, 50], shape: 'cylinder'},
  ]) {
    const mesh = make({...part, material: 'base', center: [100, part.size[1] / 2, 500]})
    assert.deepEqual(floorFootprint(mesh), new Box3().setFromObject(mesh))
  }
})

test('светлые однотонные фасады сохраняют оттенок и запас для блика', () => {
  function shade(color, texture) {
    return partFactory({finish: {color, texture}})({
      size: [400, 600, 18], center: [200, 300, 9], material: 'finish',
    }).material.color
  }
  const white = shade('#FFFFFF', 'plain')
  assert.ok(white.r > 0.74 && white.r < 0.82)
  assert.equal(white.r, white.g)
  assert.equal(white.r, white.b)
  const warm = shade('#F4F1EA')
  const original = new Color('#F4F1EA')
  assert.ok(warm.r < original.r && warm.r > warm.g && warm.g > warm.b)
  assert.ok(Math.abs(warm.r / warm.b - original.r / original.b) < 1e-6)
  assert.deepEqual(shade('#AAAAAA', 'plain'), new Color('#AAAAAA'))
  assert.deepEqual(shade('#FFF080', 'plain'), new Color('#FFF080'))
  assert.deepEqual(shade('#FFFFFF', 'metal'), new Color('#FFFFFF'))
})
