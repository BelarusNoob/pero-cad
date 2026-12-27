import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { tsImport } from 'tsx/esm/api'
import { makeCatalogMeshB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs'

const cli = 'scripts/approval3d/native.mjs'
const { execute } = await tsImport('../../' + cli, import.meta.url)
const secret = 'СкрытыйТекст'
const sha = data => createHash('sha256').update(data).digest('hex')

function fixture(edit) {
  return makeCatalogMeshB3dFixture({ root: true, rectangular: true, edit(model, catalog) {
    for (const obj of model.children) obj.children.find(n => n.name === 'Name').value = secret
    edit?.(model, catalog)
  } })
}

async function setup(t, bytes = fixture()) {
  const dir = await mkdtemp(join(tmpdir(), secret))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const model = join(dir, 'вход.B3D')
  await writeFile(model, bytes)
  return { dir, model, html: join(dir, 'карта.html'), bytes }
}

function run(code, ...args) {
  const { status, stderr, stdout } = spawnSync(process.execPath, ['--import', 'tsx', cli, 'axes', ...args],
    { encoding: 'utf8', timeout: 30000 })
  assert.equal(stderr, '')
  assert.ok(!stdout.includes(secret))
  const report = JSON.parse(stdout)
  assert.equal(status, code, stdout)
  assert.equal(report.releaseAllowed, false)
  assert.equal(report.physicalDrillingVerified, false)
  assert.equal(report.connectionsVerified, false)
  assert.match(report.message, /[а-яё]/iu)
  return report
}

test('axes печатает карту отрезков с привязкой к исходным байтам без разрешения выпуска', async t => {
  const { model, dir, bytes } = await setup(t)
  const report = run(0, model)
  assert.equal(report.status, 'projected')
  assert.equal(report.sha256, sha(bytes))
  assert.match(report.message, /присадк/iu)
  assert.equal(report.projection.coverage, 'complete')
  assert.deepEqual(report.projection.counts, { panels: 1, usedPanels: 1, axes: 2, usedAxes: 2,
    crossings: 1, touches: 0, uncertain: 0, missed: 1 })
  assert.deepEqual(report.projection.hits, [{ panelUid: 400, ownerUid: 702, index: 0, kind: 'crossing',
    entry: [12, 8, 18], exit: [12, 8, 16], length: 2, through: false }])
  assert.deepEqual(await readdir(dir), ['вход.B3D'])
  assert.deepEqual(await readFile(model), bytes)
})

test('При пропуске одной оси остаётся карта с неполным охватом и кодом 2', async t => {
  const { model, html, bytes } = await setup(t, fixture(({ children }) => {
    children[2].children = children[2].children.filter(n => n.name !== 'Trans')
  }))
  const report = run(2, model, html)
  assert.equal(report.status, 'incomplete')
  assert.match(report.message, /Карта HTML сохранена/iu)
  assert.equal(report.sha256, sha(bytes))
  assert.equal(report.projection.coverage, 'partial')
  assert.ok(report.projection.warnings.length)
  assert.equal(report.projection.counts.usedAxes, 1)
  assert.equal(report.projection.counts.crossings, 1)
  const page = await readFile(html, 'utf8')
  assert.match(page, /<!doctype html>/iu)
  assert.ok(!page.includes(secret))
  const json = page.match(/<script[^>]+type="application\/json"[^>]*>([^<]+)<\/script>/iu)
  assert.ok(json)
  assert.deepEqual(JSON.parse(json[1]), { sha256: report.sha256, projection: report.projection })
  assert.deepEqual(await readFile(model), bytes)
})

test('Карта без пересечений доступна и при полном расчёте, и при отсутствии осей', async t => {
  for (const withAxis of [false, true]) {
    const bytes = fixture(model => {
      model.children.splice(1, withAxis ? 1 : 2)
    })
    const { model, html } = await setup(t, bytes)
    const report = await execute('axes', model, html)
    assert.equal(report.status, withAxis ? 'projected' : 'incomplete')
    assert.equal(report.projection.counts.missed, Number(withAxis))
    assert.deepEqual(report.projection.hits, [])
    assert.ok((await readFile(html, 'utf8')).includes(sha(bytes)))
  }
})

test('Две записи по одному пути оставляют одну целую карту и исходный B3D', async t => {
  const { model, dir, html, bytes } = await setup(t)
  const pair = await Promise.all([execute('axes', model, html), execute('axes', model, html)])
  assert.deepEqual(pair.map(r => r.status).sort(), ['incomplete', 'projected'])
  const page = await readFile(html, 'utf8')
  assert.match(page, /<\/html>\s*$/iu)
  assert.ok(!page.includes(secret))
  const refused = await execute('axes', model, html)
  assert.equal(refused.status, 'incomplete')
  assert.match(refused.message, /HTML/iu)
  assert.deepEqual(refused.projection, pair.find(r => r.status === 'projected').projection)
  assert.equal(await readFile(html, 'utf8'), page)
  assert.deepEqual(await readFile(model), bytes)
  assert.deepEqual((await readdir(dir)).sort(), ['вход.B3D', 'карта.html'])
})

test('axes отклоняет ссылки, потоки и неверные пути, сохраняя исходные байты и приватность', async t => {
  const { model, dir, html, bytes } = await setup(t)
  const junction = join(dir, 'ссылка')
  await symlink(dir, junction, 'junction')
  for (const args of [[], [model, html, secret], [model, 'relative.html'], [model, model],
    [join(junction, 'вход.B3D'), html], [model, join(junction, 'карта.html')],
    [model, join(dir, 'нет', 'карта.html')], [model, join(dir, 'NUL.html')], [model, join(dir, 'карта.js')],
    [model, '//host/share/file.html'], [model, 'file:///new.html'], [model, model + ':stream.html'],
    [model + ':stream.b3d', html], ['//host/share/file.b3d', html], ['file:///model.b3d', html]]) {
    const report = await execute('axes', ...args)
    assert.equal(report.status, 'incomplete')
    if (args.length === 2) assert.match(report.message, /локальн/iu)
    assert.ok(!JSON.stringify(report).includes(secret))
  }
  assert.deepEqual(await readFile(model), bytes)
  assert.deepEqual((await readdir(dir)).sort(), ['вход.B3D', 'ссылка'])
})

test('Без данных, при ошибке чтения и при превышении лимита осей карта не создаётся', async t => {
  const { model, html, dir } = await setup(t)
  const empty = fixture(model => { model.children.length = 0 })
  const overBudget = fixture((model, catalog) => {
    const holes = catalog.children[0].children.find(n => n.name === 'Holes')
    holes.children = Array(1001).fill(holes.children[0])
    for (let i = 0; i < 18; i++) {
      const owner = structuredClone(model.children[1])
      owner.children.find(n => n.name === 'ID').value = 1000 + i
      model.children.push(owner)
    }
  })
  for (const data of [Buffer.alloc(0), Buffer.from(secret), empty, overBudget]) {
    await writeFile(model, data)
    const result = await execute('axes', model, html)
    assert.equal(result.status, 'incomplete')
    if (data.length) assert.equal(result.sha256, sha(data))
    if (data === overBudget) assert.match(result.message, /предел|лимит/iu)
    assert.ok(!JSON.stringify(result).includes(secret))
    assert.deepEqual(await readdir(dir), ['вход.B3D'])
    assert.deepEqual(await readFile(model), data)
  }
})
