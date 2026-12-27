import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'

const {checkApproval, checkImportedRevision, generateApproval, importApprovalRecipe, resizeApprovalRecipe} =
  await tsImport('../../apps/api/src/web/approval3d-ai.ts', import.meta.url)
const cwd = fileURLToPath(new URL('../../', import.meta.url))
const instruction = 'Измени цвет только правого верхнего фасада вместе с его рамкой на сине-зелёный #446167. Сохрани рисунок древесины, ручки и всё остальное без изменений.'
const color = '#446167'
const target = 'unit.b1.s2.r1'
const group = ['face', 'frame.left', 'frame.right', 'frame.top', 'frame.bottom'].map(key => target + '.' + key)
const bands = [2, 3].map(across => ({columns: [{type: 'drawers', count: 1, across}]}))

function sample() {
  const {spec, recipe} = importApprovalRecipe({
    kind: 'case', name: 'Комод', size: [900, 800, 490], dimensionSources: {depth: 'confirmed'},
    wood: ['front'], handle: 'knob', frame: true, ornament: 'diamond', sideFrame: true, bands,
  })
  spec.materials.trim = {color: spec.materials.front.color, texture: 'plain', roughness: 0.3}
  spec.overrides = Object.fromEntries(group.slice(1).map(id => [id, {material: 'trim'}]))
  return {spec, recipe, scene: checkApproval(spec).scene}
}

function verify(t, source) {
  const dir = mkdtempSync(join(tmpdir(), 'pero-tint-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  function save(key, value) {
    const file = join(dir, key + '.json')
    writeFileSync(file, JSON.stringify(value))
    return file
  }
  const base = save('base', source)
  const fields = save('requirements', {width: 900, height: 800, depth: 490, drawerRows: [2, 3], handles: 5})
  return (candidate, text, ok) => {
    const {status, stdout, stderr} = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/verify.mjs',
      save('candidate', candidate), fields, base, text], {cwd, encoding: 'utf8', timeout: 30000})
    assert.equal(status, ok ? 0 : 1, stderr + stdout)
    const result = JSON.parse(stdout)
    assert.equal(result.ok, ok, stdout)
    assert.deepEqual(result.layout.drawerRows, [2, 3])
    assert.ok(result.changes, stdout)
    return result
  }
}

test('verify сверяет явный оттенок фасада и каждой планки с исходной инструкцией', t => {
  const {spec} = sample()
  const check = verify(t, spec)
  const painted = structuredClone(spec)
  painted.materials.panelTint = {...spec.materials.front, color}
  painted.materials.trimTint = {...spec.materials.trim, color}
  for (const id of group) painted.overrides[id] = {material: id === group[0] ? 'panelTint' : 'trimTint'}
  assert.deepEqual(check(painted, instruction, true).changes, {added: 0, removed: 0, geometry: 0, finish: 5, motions: 0})
  for (const [id, material] of [[group[1], 'trim'], [group[1], 'panelTint'], [target + '.handle', 'trimTint'],
    [target + '.diamond', 'panelTint'], ['unit.b2.s3.r1.frame.right', 'trimTint']]) {
    const changed = structuredClone(painted)
    changed.overrides[id] = {material}
    const candidate = checkApproval(changed)
    assert.throws(() => checkImportedRevision(spec, candidate, instruction), {statusCode: 422}, id)
  }
  check(painted, instruction.replace(color, '#446187'), false)
  check(painted, 'Перекрась верхний правый фасад вместе с его рамкой в #446167, но рамку не меняй', false)
  check(painted, instruction + ' Добавь снизу ещё один ящик.', false)
})

test('verify отвергает правый нижний ящик, даже если его центр ближе к правому краю', t => {
  const {spec} = sample()
  const wrong = structuredClone(spec)
  wrong.materials.paint = {...spec.materials.front, color}
  for (const id of group) wrong.overrides[id.replace(target, 'unit.b2.s3.r1')] = {material: 'paint'}
  verify(t, spec)(wrong, 'Перекрась верхний правый фасад вместе с рамкой в #446167', false)
})

test('локальная перекраска проходит verify и два пересчёта с разными материалами рамки и филёнки', async t => {
  const {spec, recipe, scene} = sample()
  const changed = await generateApproval({
    instruction, previous: spec, recipe, images: [], signal: new AbortController().signal,
    invoke: async () => assert.fail('Вызов внешней модели'),
  })
  verify(t, spec)(changed.spec, instruction, true)
  const wider = resizeApprovalRecipe(changed.spec, changed.recipe, {width: 1020})
  const taller = resizeApprovalRecipe(wider.spec, wider.recipe, {height: 860})
  for (const [model, width, height] of [[changed, 900, 800], [wider, 1020, 800], [taller, 1020, 860]]) {
    assert.equal(model.spec.confirmedOverallDepth, 490)
    const reference = importApprovalRecipe({...recipe, size: [width, height, 490]}).scene
    assert.deepEqual(model.scene.motions, reference.motions)
    assert.equal(model.scene.parts.length, reference.parts.length)
    const finished = []
    for (const part of model.scene.parts) {
      const expected = reference.parts.find(p => p.id === part.id)
      assert.deepEqual({...part, material: expected.material}, expected)
      const source = scene.parts.find(p => p.id === part.id)
      if (!group.includes(part.id)) assert.equal(part.material, source.material)
      const before = scene.materials[source.material]
      const after = model.scene.materials[part.material]
      assert.deepEqual(after, group.includes(part.id) ? {...before, color} : before)
      if (after.color === color) finished.push(part.id)
    }
    assert.deepEqual(finished.sort(), [...group].sort())
  }
})

test('при повороте тумбы в обе стороны правая филёнка определяется со стороны фасадов', async () => {
  for (const [pedestal, keep] of [['left', ', рамку оставь как есть'], ['right', ', кроме рамки']]) {
    const {spec, scene} = importApprovalRecipe({
      kind: 'desk', name: 'Стол с тумбой', size: [1780, 765, 1430], bands, frame: true, handle: 'knob',
      desk: {perpendicular: true, pedestal, support: 'panel', pedestalWidth: 450, topDepth: 730},
    })
    const result = await generateApproval({
      previous: spec, images: [], signal: new AbortController().signal,
      instruction: 'Перекрась верхний правый фасад в #446167' + keep,
      invoke: async () => assert.fail('Вызов внешней модели'),
    })
    const painted = result.scene.parts.filter(p => result.scene.materials[p.material].color === color)
    assert.deepEqual(painted.map(p => p.id), [pedestal + '.b1.s2.r1.face'])
    const [part] = painted
    const other = scene.parts.find(p => p.id === pedestal + '.b1.s1.r1.face')
    assert.equal(part.center[0], other.center[0])
    assert.equal(part.center[2] < other.center[2], pedestal === 'left')
    assert.deepEqual(result.scene.motions, scene.motions)
  }
})
