import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { tsImport } from 'tsx/esm/api'
import { makeWorkshopB3dFixture as fixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs'

const cli = 'scripts/approval3d/native.mjs'
const { execute, compareChecks } = await tsImport('../../scripts/approval3d/native.mjs', import.meta.url)
const sha = data => createHash('sha256').update(data).digest('hex')
const secret = 'СкрытыйТекст'

async function inputs(t) {
  const root = await mkdtemp(join(tmpdir(), secret))
  t.after(() => rm(root, { recursive: true, force: true }))
  const job = join(root, 'job.json'), a = join(root, 'a.b3d'), b = join(root, 'b.b3d')
  const reference = fixture({ labels: [{ name: secret }] })
  const spec = { version: 1, confirmed: true, revisionId: randomUUID(), referenceSha256: sha(reference) }
  await writeFile(job, JSON.stringify(spec))
  await writeFile(a, reference)
  await writeFile(b, reference)
  return { job, a, b, spec, directory: join(root, 'пакет'), args: [job, a, b] }
}

function run(code, ...args) {
  const { stdout, status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', cli, ...args],
    { encoding: 'utf8', timeout: 30000 })
  assert.ok(stdout.trim(), 'Команда должна вернуть один отчёт JSON в stdout')
  assert.equal(stderr, '')
  assert.ok(!stdout.includes(secret))
  const result = JSON.parse(stdout)
  assert.equal(status, code, stdout)
  assert.equal(result.releaseAllowed, false)
  assert.match(result.message, /[а-яё]/iu)
  return result
}

test('Паспорт содержит SHA-256 исходных байтов. Совпадение одних файлов не подтверждает открытие', async t => {
  const { spec, args, a, b } = await inputs(t)
  const inspected = run(0, 'inspect', a)
  assert.equal(inspected.sha256, spec.referenceSha256)
  assert.equal(inspected.summary.holes, 2)
  const incomplete = run(2, 'compare', ...args)
  assert.equal(incomplete.status, 'incomplete')
  assert.equal(incomplete.revisionId, spec.revisionId)
  assert.ok(!Object.hasOwn(incomplete, 'decisionId'))
  assert.equal(incomplete.referenceSha256, spec.referenceSha256)
  assert.equal(incomplete.candidateSha256, spec.referenceSha256)
  assert.equal(incomplete.file.differences, 0)
  assert.equal(incomplete.native, undefined)
  assert.equal(incomplete.file.identity, undefined)
  await writeFile(b, fixture({ references: 1 }))
  const changed = run(1, 'compare', ...args)
  assert.equal(changed.status, 'different')
  assert.ok(changed.file.differences > 0)
  assert.match(changed.message, /различ|измен|расхожд/iu)
})

test('Пакет содержит копии и задания. Самоотчёт вместо журналов и один снимок недостаточны', async t => {
  const { args, directory, a } = await inputs(t)
  const prepared = run(0, 'prepare', ...args, directory)
  assert.match(prepared.manifestSha256, /^[0-9a-f]{64}$/u)
  assert.ok(!Object.hasOwn(prepared, 'decisionId'))
  for (const stage of ['a', 'b']) {
    const { commands } = JSON.parse(await readFile(join(directory, stage + '.args.json'), 'utf8'))
    assert.deepEqual(commands.map(c => c.action), ['load_model', 'inspect_model'])
    assert.deepEqual(await readFile(commands[0].params.filepath), await readFile(a))
  }
  await writeFile(join(directory, 'a.json'), JSON.stringify({ ok: true, message: secret }))
  const report = run(2, 'compare', ...args, directory, prepared.manifestSha256)
  assert.equal(report.status, 'incomplete')
  assert.equal(report.file.differences, 0)
  assert.equal(report.native, undefined)
  run(2, 'prepare', ...args, directory)
})

test('Решение сотрудника привязано к редакции и различимо в пакете и отчёте без публикации материала', async t => {
  const { job, spec, args, directory } = await inputs(t)
  const material = { uid: 400, expected: secret }
  const decisionId = randomUUID()
  await writeFile(job, JSON.stringify({ ...spec, material, decisionId }))
  const prepared = run(0, 'prepare', ...args, directory)
  const comparison = run(1, 'compare', ...args, directory, prepared.manifestSha256)
  for (const result of [prepared, comparison]) {
    assert.equal(result.revisionId, spec.revisionId)
    assert.equal(result.decisionId, decisionId)
    assert.equal(result.referenceSha256, spec.referenceSha256)
    assert.ok(!Object.hasOwn(result, 'material'))
  }
  const another = directory + '-2'
  await writeFile(job, JSON.stringify({ ...spec, material, decisionId: randomUUID() }))
  assert.equal((await execute('prepare', ...args, another)).status, 'prepared')
  const jobHash = async folder => JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8')).jobSha256
  assert.notEqual(await jobHash(directory), await jobHash(another))
})

test('Невыполненная замена одной панели считается расхождением', async t => {
  const { job, args, spec } = await inputs(t)
  await writeFile(job, JSON.stringify({ ...spec, material: { uid: 400, expected: secret } }))
  const report = run(1, 'compare', ...args)
  assert.ok(report.file.findings.some(f => f.code === 'B3D_MATERIAL'))
  assert.match(report.message, /материал/iu)
})

test('До создания папки отсекаются неподтверждённый эталон, лишние поля и двусмысленные значения', async t => {
  const { job, args, spec, directory } = await inputs(t)
  const material = { uid: 400, expected: secret }
  for (const raw of [
    ...[{ version: 2 }, { confirmed: false }, { confirmed: 'true' }, { referenceSha256: 'a'.repeat(64) },
      { referenceSha256: spec.referenceSha256.toUpperCase() }, { revisionId: secret }, { revisionId: null },
      { decisionId: null }, { decisionId: secret }, { revisionId: undefined, decisionId: randomUUID() },
      { approved: true }, { material: null }, { material: [material] }, { material: { ...material, uid: 0 } },
      { material: { ...material, expected: ' ' } }, { material: { ...material, any: true } },
    ].map(patch => JSON.stringify({ ...spec, ...patch })),
    JSON.stringify({ ...spec, material }).replace('"uid":400', '"uid":400.00000000000000001'),
    JSON.stringify({ ...spec, material }).replace('"uid":400', '"uid":56,"u\\u0069d":400'),
    '{"confirmed":false,' + JSON.stringify(spec).slice(1), JSON.stringify(spec) + ' '.repeat(65536),
    Buffer.concat([Buffer.of(0xff), Buffer.from(JSON.stringify(spec))]),
  ]) {
    await writeFile(job, raw)
    const result = await execute('prepare', ...args, directory)
    assert.equal(result.status, 'incomplete')
    assert.ok(!JSON.stringify(result).includes(secret))
    assert.ok(!existsSync(directory))
  }
})

test('Нельзя читать мусор, сетевые пути, ссылки и потоки или перезаписывать результат', async t => {
  const { a, b, args, directory } = await inputs(t)
  const link = directory + '-link'
  await symlink(join(a, '..'), link, 'junction')
  for (const path of ['//host/share/file.b3d', '\\\\host\\share\\file.b3d', 'file:///model.b3d',
    join(link, 'a.b3d'), a + ':stream.b3d', 'NUL.b3d']) {
    const report = await execute('inspect', path)
    assert.equal(report.status, 'incomplete')
    assert.match(report.message, /локальн/iu)
  }
  assert.equal((await execute('prepare', ...args, 'relative')).status, 'incomplete')
  assert.equal((await execute('prepare', ...args, join(link, 'пакет'))).status, 'incomplete')
  assert.equal((await execute('compare', ...args, directory)).status, 'incomplete')
  await truncate(b, 250 * 1024 * 1024 + 1)
  assert.equal((await execute('inspect', b)).status, 'incomplete')
  await writeFile(b, secret)
  assert.equal((await execute('prepare', ...args, directory)).status, 'incomplete')
  assert.equal((await execute('inspect', b)).status, 'incomplete')
  assert.ok(!existsSync(directory))
})

test('Обе стороны должны совпасть по операциям и привязке к UID даже при одинаковых суммах', async () => {
  const summary = { objects: 4, panels: 1, butts: 1, cuts: 2, holes: 2, holeOwners: 2 }
  const check = { before: summary, after: summary, differences: 0, issues: 0, findings: [],
    identity: { before: sha('a'), after: sha('a') } }
  const poisoned = compareChecks(check, { ...check, after: { ...summary, cuts: secret } })
  assert.equal(poisoned.status, 'incomplete')
  assert.ok(!JSON.stringify(poisoned).includes(secret))
  const result = compareChecks(check, check)
  assert.equal(result.status, 'matched')
  assert.equal(result.releaseAllowed, false)
  assert.equal(result.physicalDrillingVerified, false)
  assert.equal(result.connectionsVerified, false)
  assert.match(result.message, /присадк/iu)
  assert.match(result.message, /связ/iu)
  assert.equal(result.native.identity, undefined)
  for (const side of ['before', 'after']) {
    for (const field of Object.keys(summary)) {
      const wrong = { ...check, [side]: { ...summary, [field]: summary[field] + 1 } }
      assert.equal(compareChecks(check, wrong).status, 'incomplete')
    }
    const foreign = { ...check, identity: { ...check.identity, [side]: sha('other') } }
    assert.equal(compareChecks(foreign, check).status, 'incomplete')
  }
  for (const patch of [{ identity: undefined }, { issues: 1 }, { issues: undefined }, { differences: undefined }]) {
    assert.equal(compareChecks(check, { ...check, ...patch }).status, 'incomplete')
    assert.equal(compareChecks({ ...check, ...patch }, check).status, 'incomplete')
  }
  assert.equal(compareChecks(check, { ...check, differences: 1 }).status, 'different')
})

// Поля общей проверки соответствуют makeWorkshopB3dFixture с одной установкой и без выборок.
function workshopSnapshot({ diameter = 6, depth = 14, mode = 2, position = [0, 0, 0], direction = [0, 0, -1],
  thickness = 18, material = 'Контрольная плита', nested = false } = {}) {
  const zero = [0, 0, 0]
  const common = { name: secret, art_pos: '', material: '', is_list: false, parent_path: null, parent_uid: null,
    position: zero, bounds: { min: zero, max: [140, 80, 18] }, holes: [], issues: [],
    frame: { origin_global: zero, x_global: [1, 0, 0], y_global: [0, 1, 0], z_global: [0, 0, 1] } }
  const inGroup = { parent_path: '1', parent_uid: 200, native_parent_uid: 200 }
  const path = nested ? '1/1' : '2'
  const hole = { index: 0, owner_uid: 1000, owner_path: path, diameter, depth, drill_mode_code: mode,
    position_local: position, position_global: position, direction_local: direction, direction_global: direction }
  const corners = [[0, 0], [140, 0], [140, 80], [0, 80]]
  const contour = { min: [0, 0], max: [140, 80], width: 140, height: 80, elements: corners.map((start, index) =>
    ({ index, kind: 'line', start, end: corners[(index + 1) % 4], length: index % 2 ? 80 : 140 })) }
  const objects = [
    { ...common, uid: 100, type: 'object', path: '0' },
    { ...common, uid: 200, type: 'list', path: '1', is_list: true, is_fastener: false, child_count: nested ? 2 : 1 },
    { ...common, ...inGroup, uid: 400, type: 'panel', path: '1/0', material, thickness, bent: false,
      butts: [], cuts: [], contour },
    { ...common, ...(nested ? inGroup : {}), uid: 1000, type: 'hole_owner', path, holes: [hole] },
  ]
  const classes = Object.fromEntries(objects.map(row => [row.type, { count: 1, field_issues: {} }]))
  return { objects, classes, root_count: nested ? 2 : 3, object_count: 4, panel_count: 1, hole_count: 1,
    hole_owner_count: 1, butt_count: 0, cut_count: 0, compound_fastener_count: 0 }
}

test('Два одинаковых снимка должны совпасть с B3D по параметрам панели, отверстиям и вложенности', async () => {
  const { compareApprovalB3d } = await tsImport('../../packages/web-model/src/approval-b3d.ts', import.meta.url)
  const { compareSnapshots } = await import('../../scripts/approval3d/native-probe.mjs')
  const reference = fixture({ references: 1, omittedCuts: 0 })
  const file = compareApprovalB3d({ reference, candidate: reference })
  function verify(params) {
    const native = compareSnapshots(workshopSnapshot(params), workshopSnapshot(params))
    assert.equal(native.issues, 0)
    assert.equal(native.differences, 0)
    const result = compareChecks(file, native)
    assert.equal(result.releaseAllowed, false)
    assert.doesNotMatch(JSON.stringify(result), /СкрытыйТекст|Контрольная плита|identity/u)
    return result
  }
  assert.equal(verify({}).status, 'matched')
  for (const patch of [
    { diameter: 6 + 1e-10 }, { depth: 13 }, { mode: 1 }, { position: [1, 0, 0] }, { direction: [0, 0, 1] },
    { thickness: 18 + 1e-10 }, { material: secret }, { nested: true },
  ]) {
    const report = verify(patch)
    assert.equal(report.status, 'incomplete')
    assert.match(report.message, /материал.*толщин.*отверст/iu)
  }
})
