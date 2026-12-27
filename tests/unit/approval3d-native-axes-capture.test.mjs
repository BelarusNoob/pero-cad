import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { tsImport } from 'tsx/esm/api'
import { makeCatalogMeshB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs'

const cli = 'scripts/approval3d/native.mjs'
const { execute } = await tsImport('../../' + cli, import.meta.url)
const secret = 'СкрытыйТекст'
const sha = data => createHash('sha256').update(data).digest('hex')
const corners = [[0, 0], [140, 0], [140, 80], [0, 80]]

function model({ grouped, shift = 0, material = 'Контрольная плита' }) {
  return makeCatalogMeshB3dFixture({ root: true, rectangular: true, edit(root) {
    for (const obj of root.children) obj.children.find(n => n.name === 'Name').value = secret
    root.children[0].children.find(n => n.name === 'Mat').value = material
    root.children[1].children.find(n => n.name === 'Trans').children.find(n => n.name === 'X').value = shift
    if (grouped) {
      const field = (name, value) => ({ name, value, children: [] })
      root.children = [{ name: 'Obj', children: [field('ID', 1234), field('Type', 1005), field('Name', secret),
        field('JointLength', 0), { name: 'Params', children: [] }, { name: 'Objs', children: root.children }] }]
    }
  } })
}

// Синтетический ответ чтения тех же трёх деталей. Сценарий из пакета не исполняется.
function rows({ grouped, shift = 0, material = 'Контрольная плита' }) {
  function row(uid, index, type, x) {
    const child = grouped && type !== 'list'
    const position = [x, 0, 0]
    return { uid, name: secret, art_pos: '', type, position, bounds: { min: position, max: [x + 250, 80, 20] },
      parent_uid: child ? 1234 : null, parent_path: child ? '0' : null,
      ...(child && { native_parent_uid: 1234 }), path: child ? '0/' + index : String(index),
      frame: { origin_global: position, x_global: [1, 0, 0], y_global: [0, 1, 0], z_global: [0, 0, 1] },
      is_list: type === 'list', material: secret, holes: [], issues: [] }
  }
  function owner(uid, index, x) {
    const record = row(uid, index, 'hole_owner', x)
    record.holes = [{ index: 0, owner_uid: uid, owner_path: record.path,
      position_local: [12, 8, 20], position_global: [x + 12, 8, 20],
      direction_local: [0, 0, -1], direction_global: [0, 0, -1], diameter: 4, depth: 4, drill_mode_code: 2 }]
    return record
  }
  const panel = { ...row(400, 0, 'panel', 0), holes: null, issues: [['Holes', 'unavailable']],
    material, thickness: 18, bent: false, cuts: [], butts: [],
    contour: { min: [0, 0], max: [140, 80], width: 140, height: 80,
      elements: corners.map((start, index) => ({ index, start, end: corners[(index + 1) % 4],
        kind: 'line', length: index % 2 ? 80 : 140 })) } }
  const objects = [panel, owner(702, 1, shift), owner(703, 2, 150)]
  if (grouped) objects.unshift({ ...row(1234, 0, 'list', 0), child_count: 3, is_fastener: null,
    issues: [['IsFastener', 'invalid_boolean']] })
  return objects
}

function batch(...pairs) {
  return { request_id: randomUUID(), protocol_version: 1, state: 'succeeded', ok: true, completed_count: pairs.length,
    partial: false, mutation_state: 'changed', results: pairs.map(([action, result], index) =>
      ({ index, action, status: 'succeeded', result })) }
}

async function record(folder, stage, { model: filepath, capture }, options) {
  const path = suffix => join(folder, stage + suffix + '.json')
  const execution = batch(['diagnostic_script', { ok: true }])
  const objects = rows(options)
  const counts = { object_count: objects.length, root_count: options.grouped ? 1 : 3, panel_count: 1, units: 'mm' }
  const snapshot = { schema: 2, capture, request_id: execution.request_id, model_filename: filepath, ok: true,
    tree_complete: true, uid_complete: true, ...counts, hole_count: 2, hole_owner_count: 2, compound_fastener_count: 0,
    butt_count: 0, cut_count: 0, issues: [], objects, classes: {
      ...(options.grouped && { list: { count: 1, field_issues: { 'IsFastener/invalid_boolean': 1 } } }),
      panel: { count: 1, field_issues: { 'Holes/unavailable': 1 } }, hole_owner: { count: 2, field_issues: {} },
    } }
  const inspect = { ...counts, count: objects.length, ok: true, model_filename: filepath, truncated: false,
    unavailable_fields: [], objects: objects.map(r => ({ uid: r.uid, name: r.name, path: r.path,
      parent_path: r.parent_path ?? '', type: r.type === 'hole_owner' ? 'object' : r.type,
      position: r.position, bounds: r.bounds, unavailable_fields: [],
      ...(r.type === 'panel' && { material: r.material, bent: false, thickness: 18, contour: { count: 4, width: 140, height: 80 } }) })) }
  const result = batch(['load_model', { ok: true, filepath, verification: 'API call completed' }], ['inspect_model', inspect])
  const open = { server: { name: 'bazis-batch-bridge' }, tool: 'bazis_execute_batch', response: {
    isError: false, structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] } }
  const journal = { ok: true, request_id: execution.request_id, execution, started_at: Date.now() / 1000,
    script: join(folder, stage + '.js'), result_path: path(''), result_encoding: 'utf-8-sig', result: snapshot }
  const save = async () => {
    await writeFile(path('.open'), JSON.stringify(open))
    await writeFile(path('.journal'), JSON.stringify(journal))
    await writeFile(path(''), JSON.stringify(snapshot))
  }
  await save()
  return { snapshot, journal, open, save, path, filepath }
}

async function setup(t, a = {}, b = a, jobMaterial) {
  const root = await mkdtemp(join(tmpdir(), secret))
  t.after(() => rm(root, { recursive: true, force: true }))
  const job = join(root, 'job.json'), reference = join(root, 'a.b3d'), candidate = join(root, 'b.b3d')
  const folder = join(root, 'пакет'), html = join(root, 'карта.html')
  const spec = { version: 1, confirmed: true, revisionId: randomUUID(), decisionId: randomUUID(),
    referenceSha256: sha(model(a)), material: jobMaterial }
  await writeFile(job, JSON.stringify(spec))
  await writeFile(reference, model(a))
  await writeFile(candidate, model(b))
  const paths = [job, reference, candidate, folder]
  const { status, manifestSha256 } = await execute('prepare', ...paths)
  assert.equal(status, 'prepared')
  const manifest = join(folder, 'manifest.json')
  const { stages } = JSON.parse(await readFile(manifest, 'utf8'))
  return { root, job, spec, html, manifest, paths, args: [...paths, manifestSha256],
    a: await record(folder, 'a', stages.a, a), b: await record(folder, 'b', stages.b, b) }
}

function diagnostic(report) {
  assert.equal(report.status, 'incomplete')
  assert.equal(report.releaseAllowed, false)
  assert.equal(report.physicalDrillingVerified, false)
  assert.equal(report.connectionsVerified, false)
  assert.match(report.message, /[а-яё]/iu)
  assert.doesNotMatch(JSON.stringify(report), /СкрытыйТекст|Контрольная плита|[a-f0-9]{8}-[a-f0-9]{4}-4/iu)
}

async function rejected(args, html) {
  const result = await execute('axes-native', ...args, html)
  diagnostic(result)
  assert.ok(!('projection' in result), JSON.stringify(result))
  assert.ok(!existsSync(html))
  return result.message
}

test('axes-native использует выбранную копию и её журнал при различиях пары, всегда с кодом 2', async t => {
  const { args, html } = await setup(t, {}, { shift: 5 })
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', cli, 'axes-native', ...args, 'candidate', html],
    { encoding: 'utf8', timeout: 30000 })
  assert.equal(stderr, '')
  assert.equal(status, 2, stdout)
  const report = JSON.parse(stdout)
  diagnostic(report)
  assert.equal(report.sha256, sha(model({ shift: 5 })), report.message)
  assert.equal(report.projection.coverage, 'partial')
  assert.equal(report.projection.axes[0].start[0], 17)
  assert.deepEqual(report.projection.nativeSource, { side: 'candidate', comparison: 'different', confirmedGroups: 0,
    original: { usedPanels: 1, usedAxes: 2, crossings: 1, touches: 0, uncertain: 0, missed: 1 } })
  assert.match(report.message, /расхожд|различ/iu)
  const page = await readFile(html, 'utf8')
  assert.ok(!page.includes(secret))
  const json = page.match(/<script[^>]+type="application\/json"[^>]*>([^<]+)<\/script>/iu)
  assert.deepEqual(JSON.parse(json[1]), { sha256: report.sha256, projection: report.projection })
  const reference = await execute('axes-native', ...args, 'reference')
  diagnostic(reference)
  assert.equal(reference.sha256, sha(model({})))
  assert.equal(reference.projection.axes[0].start[0], 12)
  assert.equal(reference.projection.nativeSource.side, 'reference')
  const refused = await execute('axes-native', ...args, 'reference', html)
  assert.ok(!refused.projection)
  assert.equal(await readFile(html, 'utf8'), page)
})

test('Одинаковые протоколы с недоступными Holes у панели позволяют диагностику, без изменения axes и compare', async t => {
  const { args } = await setup(t)
  const before = await execute('axes', args[1])
  const comparison = await execute('compare', ...args)
  assert.equal(comparison.status, 'matched', comparison.message)
  const report = await execute('axes-native', ...args, 'reference')
  diagnostic(report)
  assert.equal(report.projection?.nativeSource.comparison, comparison.status, report.message)
  assert.equal(report.projection.coverage, 'partial')
  assert.deepEqual(await execute('axes', args[1]), before)
  assert.deepEqual(await execute('compare', ...args), comparison)
})

test('Пропущенное положение группы можно дополнить при недостоверном IsFastener, сохраняя неполноту пары', async t => {
  const { args } = await setup(t, { grouped: true })
  const before = await execute('axes', args[1])
  const report = await execute('axes-native', ...args, 'reference')
  diagnostic(report)
  assert.equal(report.projection?.nativeSource.comparison, 'incomplete', report.message)
  assert.equal(report.projection.nativeSource.confirmedGroups, 1)
  assert.equal(report.projection.nativeSource.original.usedAxes, 0)
  assert.equal(report.projection.counts.crossings, 1)
  assert.deepEqual(await execute('axes', args[1]), before)
})

test('Подмена задания, копии, папки или стороны не даёт обычной карты вместо отказа', async t => {
  const { root, args, paths, html, spec, job, b } = await setup(t)
  const query = [...args, 'reference']
  const alias = join(root, 'ссылка')
  await symlink(paths[3], alias, 'junction')
  for (const bad of [[...paths, '0'.repeat(64), 'reference'], [...args, 'a'], args,
    [...args, 'reference', 'extra'], [...args.slice(0, 3), alias, args[4], 'reference']]) await rejected(bad, html)
  for (const change of [{ revisionId: randomUUID() }, { decisionId: randomUUID() }, { confirmed: false },
    { material: { uid: 400, expected: secret } }, { referenceSha256: '0'.repeat(64) }]) {
    await writeFile(job, JSON.stringify({ ...spec, ...change }))
    await rejected(query, html)
  }
  await writeFile(job, JSON.stringify(spec).replace('{', '{"confirmed":false,'))
  await rejected(query, html)
  await writeFile(job, JSON.stringify(spec))
  for (const file of [paths[2], b.filepath]) {
    await writeFile(file, model({ shift: 5 }))
    await rejected(query, html)
    await writeFile(file, model({}))
  }
})

test('Повтор ключа запрещён в манифесте, вложенном ответе открытия и в каждом файле обеих сторон', async t => {
  const { manifest, paths, args, html, a, b } = await setup(t)
  const query = [...args, 'reference']
  for (const stage of [a, b]) {
    for (const suffix of ['', '.open', '.journal']) {
      const file = stage.path(suffix)
      const raw = await readFile(file, 'utf8')
      const changed = raw.replace('"uid":400', '"u\\u0069d":999,"uid":400')
      assert.notEqual(raw, changed)
      await writeFile(file, changed)
      assert.match(await rejected(query, html), /протокол|пакет/iu)
      await stage.save()
    }
    const original = stage.open.response.content[0].text
    stage.open.response.content[0].text = original.replace('{', '{"ok":false,')
    await stage.save()
    await rejected(query, html)
    stage.open.response.content[0].text = original
    await stage.save()
  }
  const raw = (await readFile(manifest, 'utf8')).replace('{', '{"version":0,')
  await writeFile(manifest, raw)
  await rejected([...paths, sha(raw), 'reference'], html)
})

test('Повреждение второй стороны и согласованные подмены на обеих сторонах блокируют карту', async t => {
  const { args, html, a, b } = await setup(t)
  const query = [...args, 'reference']
  const started = b.journal.started_at
  b.journal.started_at = 1
  await b.save()
  await rejected(query, html)
  b.journal.started_at = started
  b.snapshot.hole_count++
  await b.save()
  await rejected(query, html)
  b.snapshot.hole_count--
  for (const stage of [a, b]) {
    const hole = stage.snapshot.objects[1].holes[0]
    hole.depth++
    await stage.save()
  }
  assert.match(await rejected(query, html), /сним|файл/iu)
})

test('Допустимая замена материала меняет отпечаток только выбранного снимка, замеры сверяются заново', async t => {
  const { args, job, spec, a, b, html } = await setup(t, {}, { material: secret }, { uid: 400, expected: secret })
  const chosen = [...args, 'candidate']
  const result = await execute('axes-native', ...chosen)
  diagnostic(result)
  assert.equal(result.projection?.nativeSource.comparison, 'matched', result.message)
  await writeFile(job, JSON.stringify({ ...spec, dimensions: { width: 300, height: 80, depth: 20 } }))
  const changed = await execute('axes-native', ...chosen)
  assert.equal(changed.projection?.nativeSource.comparison, 'different', changed.message)
  assert.match(changed.message, /расхожд|различ/iu)
  // Сделаем журналы согласованными друг с другом, но привяжем новую модель к материалу эталона.
  b.snapshot.objects[0].material = a.snapshot.objects[0].material
  const { structuredContent, content } = b.open.response
  structuredContent.results[1].result.objects[0].material = a.snapshot.objects[0].material
  content[0].text = JSON.stringify(structuredContent)
  await b.save()
  assert.match(await rejected(chosen, html), /сним/iu)
})

test('Округлённый UID и неоднозначное текстовое представление журнала нельзя принять как подтверждение', async t => {
  const { args, a, html } = await setup(t)
  const query = [...args, 'reference']
  await writeFile(a.path(''), JSON.stringify(a.snapshot).replace('"uid":400', '"uid":400.000000000000000001'))
  await rejected(query, html)
  const text = a.open.response.content[0].text
  a.open.response.content[0].text = [text]
  await a.save()
  await rejected(query, html)
})

test('Усечение, ошибки и противоречивые признаки в любом журнале исключают расширенную карту', async t => {
  const { args, html, a, b } = await setup(t)
  const query = [...args, 'reference']
  for (const stage of [a, b]) {
    const { structuredContent, content } = stage.open.response
    const inspect = structuredContent.results[1].result
    for (const [object, key, value] of [
      [stage.snapshot, 'truncated', 1], [stage.snapshot, 'truncated', 'true'], [stage.snapshot, 'truncated', null],
      [stage.snapshot, 'error', 'model_changed'], [stage.snapshot, 'consistent_snapshot', false],
      [stage.snapshot.objects[0].contour.elements[0], 'error', 'read_error'],
      [stage.journal, 'error', 'model_mismatch'], [stage.journal.execution.results[0].result, 'partial', true],
      [stage.open.response, 'error', 'load_failed'], [inspect, 'consistent_snapshot', false],
      [inspect.objects[1], 'truncated', 'false'], [inspect.objects[0], 'errors', ['read_error']],
    ]) {
      object[key] = value
      content[0].text = JSON.stringify(structuredContent)
      await stage.save()
      await rejected(query, html)
      delete object[key]
    }
    stage.snapshot.truncated = false
    inspect.consistent_snapshot = true
    content[0].text = JSON.stringify(structuredContent)
    stage.journal.error = null
    await stage.save()
    assert.equal((await execute('axes-native', ...query)).projection?.nativeSource.comparison, 'matched')
  }
})

test('Зеркальная система координат второй копии исключает карту выбранной стороны', async t => {
  const { args, html, a, b } = await setup(t)
  for (const [stage, side] of [[a, 'candidate'], [b, 'reference']]) {
    const axis = stage.snapshot.objects[0].frame.x_global
    axis[0] = -1
    await stage.save()
    assert.equal((await execute('compare', ...args)).status, 'different')
    await rejected([...args, side], html)
    axis[0] = 1
    await stage.save()
  }
})
