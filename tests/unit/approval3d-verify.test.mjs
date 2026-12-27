import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const spec = {
  name: 'Частный проект', size: [800, 720, 440], confirmedOverallDepth: 470,
  dimensionSources: { height: 'confirmed' }, assumptions: ['Служебное примечание'],
  cabinets: [{ id: 'cab', handle: 'bar', sections: [
    { rows: [{ kind: 'door', shelves: 1 }] }, { rows: [{ kind: 'drawer', count: 2 }] },
  ] }],
}
const actual = { width: 800, height: 720, depth: 470, doors: 1, drawers: 2, drawerDirection: 'front' }

function verify(t, status, candidate, requirements, ...revision) {
  const dir = mkdtempSync(join(tmpdir(), 'pero-verify-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function file(name, value) {
    const path = join(dir, name)
    writeFileSync(path, '\uFEFF' + (typeof value === 'string' ? value : JSON.stringify(value)))
    return path
  }
  const input = file('кандидат на проверку.json', candidate)
  const before = readFileSync(input)
  const args = [input, file('замеры.json', requirements)]
  if (revision.length) args.push(file('база.json', revision[0]), ...revision.slice(1))
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/verify.mjs', ...args],
    { cwd, encoding: 'utf8', timeout: 30000 })
  assert.equal(result.status, status, result.stderr + result.stdout)
  assert.deepEqual(readFileSync(input), before)
  assert.doesNotMatch(result.stdout + result.stderr, /Частный проект|Служебное примечание|"scene"|"spec"|"parts"|SECRET_TOKEN/u)
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.ok, status === 0)
  return summary
}

test('локально проверяет замеры с ручками и направления, оставляет неизвестные поля незаданными', t => {
  assert.deepEqual(verify(t, 0, spec, actual), { ok: true, actual })
  assert.deepEqual(verify(t, 0, spec, {}), { ok: true, actual })
  const failed = verify(t, 1, spec, { depth: 440, drawerDirection: 'left', doors: 0 })
  assert.deepEqual(failed.actual, actual)
  assert.match(failed.error, /задано 440.+по модели 470/u)
  assert.match(failed.error, /створок/u)
  assert.match(failed.error, /влево.+вперёд/u)
})

test('сравнивает с конкретной базой, отклоняет расхождение текста, потерю полки и неизвестную команду', t => {
  const wider = { ...spec, size: [1000, 720, 440] }
  const edit = 'Ширина 1000 мм'
  const result = verify(t, 0, wider, { width: 1000 }, spec, edit)
  assert.equal(result.actual.width, 1000)
  assert.ok(result.changes.geometry > 0)
  assert.equal(result.changes.removed, 0)
  assert.match(verify(t, 1, wider, { width: 1000 }, spec, 'Ширина 900 мм').error, /текст/iu)
  const lost = structuredClone(wider)
  lost.cabinets[0].sections[0].rows[0].shelves = 0
  assert.equal(verify(t, 1, lost, {}, spec, edit).changes.removed, 1)
  assert.match(verify(t, 1, { ...lost, size: spec.size }, {}, spec, 'Новый вариант').error, /уточните/iu)
  assert.match(verify(t, 1, { ...wider, size: [1000, 800, 440] }, { height: 800 }, spec, edit).error, /высота/iu)
})

test('отклоняет исполняемый текст, недопустимые параметры, ошибочную геометрию и неполное задание', t => {
  assert.match(verify(t, 1, 'console.log("SECRET_TOKEN")', {}).error, /JSON/u)
  assert.match(verify(t, 1, spec, { drawers: '2' }).error, /проверьте/iu)
  assert.match(verify(t, 1, { ...spec, confirmedOverallDepth: 999 }, {}).error, /габарит/iu)
  assert.match(verify(t, 1, spec, {}, spec).error, /verify\.mjs/u)
})
