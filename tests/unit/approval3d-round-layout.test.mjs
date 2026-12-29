import test from 'node:test'
import assert from 'node:assert/strict'
import {compile} from '../../scripts/approval3d/geometry.mjs'
import {frontRows, measureLayout, scopedDrawers} from '../../scripts/approval3d/geometry-layout.mjs'

// Синтетическая сцена без рецепта. Номера ящиков идут от пола.
function band(id, y, height, start, end, motion) {
  const arc = r => Array.from({length: 65}, (_, i) => {
    const angle = start + (end - start) * i / 64
    return [r * Math.sin(angle), r * Math.cos(angle)]
  })
  const points = [...arc(220), ...arc(204).reverse()]
  const [[x, w], [z, d]] = [0, 1].map(axis => {
    const values = points.map(p => p[axis])
    return [(Math.min(...values) + Math.max(...values)) / 2, Math.max(...values) - Math.min(...values)]
  })
  return {id, name: id, shape: 'prism', material: 'front', motion, center: [220 + x, y, 220 + z], size: [w, height, d],
    outline: points.map(([u, v]) => [u - x, v - z])}
}

function model() {
  const disk = (id, y) => ({id, name: id, material: 'front', shape: 'cylinder', size: [440, 10, 440], center: [220, y, 220]})
  const a = Math.PI / 3
  const motions = ['first', 'second', 'third'].map(id => ({id, name: id, kind: 'slide', delta: [0, 0, 146]}))
  return compile({name: 'Стенд', size: [440, 337, 440], motions, materials: {front: {color: '#827169'}},
    parts: [disk('deck', 5), disk('cap', 332),
      band('back.0', 168.5, 317, a + 0.01, Math.PI),
      band('back.1', 168.5, 317, Math.PI, 2 * Math.PI - a - 0.01),
      ...motions.map(({id}, i) => band(id + '.face', 63.5 + 105 * i, 103, -a, a, id))]})
}

const fronts = scene => scene.parts.filter(p => p.id.endsWith('.face'))

test('Порядок радиусных фасадов и диаметр определяются положением дуг в закрытой модели', () => {
  const scene = model()
  scene.motions.reverse()
  const before = structuredClone(scene)
  assert.deepEqual(measureLayout(scene).drawerRows, [1, 1, 1])
  assert.equal(measureLayout(scene).diameter, 440)
  const faces = fronts(scene)
  assert.deepEqual(frontRows(scene, faces), [[faces[2]], [faces[1]], [faces[0]]])
  assert.deepEqual(scopedDrawers(scene, 'pedestal'), faces.slice().reverse())
  assert.deepEqual(scopedDrawers(scene, 'desk'), [])
  assert.deepEqual(scene, before)
})

test('Проверяем круговую стенку, непрерывность проёма и зазоры до вывода об отсутствии ниш', () => {
  const scene = model()
  assert.equal(measureLayout(scene).openCells, 0)
  assert.deepEqual(measureLayout(scene).openColumns, [])
  const gap = model()
  gap.parts = gap.parts.filter(p => p.motion !== 'second')
  gap.motions = gap.motions.filter(m => m.id !== 'second')
  assert.equal(measureLayout(gap).openCells, undefined)
  for (const change of [
    s => { s.parts = s.parts.filter(p => p.id !== 'back.1') },
    s => { s.parts.find(p => p.id === 'back.1').center[1] += 12 },
    s => { s.parts.find(p => p.id === 'back.0').outline[10][1] += 5 },
    s => { s.parts.find(p => p.id === 'cap').center[0] += 3 },
    s => { fronts(s)[1].outline[43][0] += 8 },
    s => { fronts(s)[0].outline[95][0] -= 6 },
    s => { fronts(s)[0].motion = 'second' },
    s => { fronts(s)[2].center[1] -= 7 },
    s => { s.motions[0].delta = [0, 0, -120] },
    s => { s.motions[1].delta = [1, 0, 145] },
    s => { s.parts.push({...fronts(s)[0], id: 'extra.face'}) },
  ]) {
    const changed = model()
    change(changed)
    assert.equal(measureLayout(changed).diameter, undefined, String(change))
    assert.equal(measureLayout(changed).openCells, undefined, String(change))
    assert.equal(frontRows(changed, fronts(changed)), undefined, String(change))
    assert.deepEqual(scopedDrawers(changed, 'pedestal'), [], String(change))
  }
})

test('Центральная кнопка с основанием и ножкой считается один раз только в своей группе', () => {
  const scene = model()
  assert.equal(measureLayout(scene).handles, 0)
  for (const {motion, center} of fronts(scene)) {
    for (const [suffix, z, depth, width] of [['', 455, 8, 24], ['.stem', 447, 8, 10], ['.base', 441.5, 3, 16]]) {
      scene.parts.push({id: motion + '.handle' + suffix, name: 'Элемент', material: 'front', shape: 'cylinder',
        role: 'handle', motion, rotation: [Math.PI / 2, 0, 0], center: [220, center[1], z], size: [width, depth, width]})
    }
  }
  assert.equal(measureLayout(compile(scene)).handles, 3)
  for (const change of [
    p => { p.motion = 'second' },
    p => { p.center[0] += 5 },
    p => { p.center[1] += 5 },
    p => { p.center[2] += 5 },
    p => { p.rotation = [0, 0, 0] },
    p => { delete p.role },
    p => { p.id = 'first.handle.second' },
  ]) {
    for (const suffix of ['', '.stem', '.base']) {
      const changed = structuredClone(scene)
      change(changed.parts.find(p => p.id === 'first.handle' + suffix))
      assert.equal(measureLayout(changed).handles, undefined, String(change) + suffix)
    }
  }
})
