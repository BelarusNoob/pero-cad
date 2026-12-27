import test from 'node:test'
import assert from 'node:assert/strict'
import { OrthographicCamera } from 'three'
import { drawDimensions, sizeLabels } from '../../scripts/approval3d/viewer-dimensions.mjs'
import { frontAzimuth } from '../../scripts/approval3d/viewer-stage.mjs'

const quarter = Math.PI / 2
const drawer = {id: 'drawer', kind: 'slide', delta: [-250, 0, 0]}
const door = {id: 'door', kind: 'hinge', pivot: [1000, 250, 0], angle: -quarter}
const face = {motion: drawer.id, size: [410, 140, 18], center: [1009, 250, 750], rotation: [0, -quarter, 0]}
const leaf = {motion: door.id, size: [490, 450, 18], center: [1009, 250, 245], rotation: [0, -quarter, 0]}

for (const sign of [-1, 1]) {
  test('фасады сбоку, направление X со знаком ' + sign, () => {
    const rotation = [0, sign * quarter, 0]
    const motions = [{...drawer, delta: [sign * 250, 0, 0]}, {...door, angle: sign * quarter}]
    const parts = [
      {motion: drawer.id, size: [400, 6, 350], center: [1009 - sign * 184, 190, 750], rotation},
      {...face, rotation}, {...leaf, rotation},
      {...leaf, role: 'handle', rotation: [0, 0, 0]},
    ]
    assert.equal(frontAzimuth({motions, parts}), sign * quarter)
    assert.equal(frontAzimuth({motions: motions.slice(0, 1), parts}), sign * quarter)
    assert.equal(frontAzimuth({motions: motions.slice(1), parts}), sign * quarter)
  })
}

test('двустворчатые двери с противоположными петлями открываются в одну сторону', () => {
  const opposite = {...door, id: 'second', angle: quarter, pivot: [1000, 250, 980]}
  const second = {...leaf, motion: opposite.id, center: [1009, 250, 735]}
  assert.equal(frontAzimuth({motions: [door, opposite], parts: [leaf, second]}), -quarter)
})

test('обычный фасад, раздвижная створка и неоднозначные направления сохраняют вид со стороны Z', () => {
  const parts = [face, leaf]
  assert.equal(frontAzimuth({motions: [], parts: []}), 0)
  assert.equal(frontAzimuth({motions: [drawer], parts: [{...face, rotation: undefined}]}), 0)
  assert.equal(frontAzimuth({motions: [drawer, door], parts: [face, {...leaf, rotation: undefined}]}), 0)
  for (const delta of [[0, 0, 250], [250, 0, 0], [-250, 0, 10], [-250, 5, 0]]) {
    assert.equal(frontAzimuth({motions: [{...drawer, delta}, door], parts}), 0)
  }
})

test('сбоку ширина выводится внизу, спереди глубина остаётся вверху', () => {
  const size = [1800, 756, 1600]
  const labels = sizeLabels({size})
  const camera = new OrthographicCamera(-1200, 1200, 600, -600, 1, 20000)
  const nodes = []
  const svg = {
    replaceChildren() { nodes.length = 0 },
    append(node) { nodes.push(node) },
    setAttribute() {},
  }
  const doc = globalThis.document
  globalThis.document = {
    createElementNS(_, tag) { return {tag, setAttribute(key, value) { this[key] = value }} },
  }
  try {
    for (const azimuth of [-quarter, quarter, 0, 0.6]) {
      camera.position.setFromSphericalCoords(6000, quarter, azimuth)
      camera.lookAt(0, 0, 0)
      camera.updateMatrixWorld()
      drawDimensions(svg, camera, labels, 800, 400)
      const captions = nodes.filter(n => n.tag === 'text')
      assert.equal(captions.length, 3)
      if (Math.abs(azimuth) === quarter) {
        assert.ok(captions[0].y > 350)
        assert.ok(captions[2].transform)
      } else if (azimuth === 0) {
        assert.equal(captions[2].y, 17)
        assert.ok(captions[0].transform)
      } else {
        assert.ok(captions.every(n => n.transform))
      }
    }
  } finally {
    if (doc === undefined) delete globalThis.document
    else globalThis.document = doc
  }
})
