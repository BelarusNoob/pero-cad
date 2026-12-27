import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { tsImport } from 'tsx/esm/api'
import { makeCatalogMeshB3dFixture, makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs'

const { localReport, checkedJob, referenceHash } = await tsImport(
  '../../apps/web/src/approval3d-engineering-files.ts', import.meta.url)
const referenceSha256 = 'a'.repeat(64), candidateSha256 = 'b'.repeat(64)
const expected = { width: 1200.1254, height: 780, depth: 490.25 }
const measurements = { ...expected, doors: 1, drawers: 0 }
const decision = { id: 'decision', revisionId: 'revision', mode: 'reference', confirmed: true, referenceSha256, measurements }
const binding = { decisionId: decision.id, revisionId: decision.revisionId, referenceSha256 }
const summary = { objects: 4, panels: 1, butts: 0, cuts: 0, holes: 1, holeOwners: 1 }
const check = { before: summary, after: summary, differences: 0, issues: 0, findings: [] }
const dimensions = { expected, reference: expected, candidate: expected, status: 'matched', toleranceMm: 0.001 }
const report = { ...binding, candidateSha256, status: 'matched', dimensions, releaseAllowed: false,
  physicalDrillingVerified: false, connectionsVerified: false, file: check, native: check }
const job = { ...binding, version: 1, confirmed: true, dimensions: expected }

test('Из отчёта остаются только проверенные габариты, счётчики, статус и хеш модели', () => {
  for (const status of ['matched', 'different', 'incomplete']) {
    const differences = status === 'different' ? 1 : 0
    const raw = { ...report, status, message: 'Скрытый текст', file: { ...check, differences },
      native: status === 'incomplete' ? undefined : check }
    assert.deepEqual(localReport(JSON.stringify(raw), decision), { status, candidateSha256,
      panels: 1, holes: 1, differences, issues: 0, dimensions, hasNative: status !== 'incomplete' })
  }
})

test('Задание и отчёт привязаны к каждому точному замеру решения без округления или перестановок', () => {
  for (const value of [undefined, null, [], { ...expected, width: 1200.125 },
    { ...expected, depth: expected.height, height: expected.depth }, measurements, { ...expected, comment: 'Текст' }]) {
    assert.throws(() => checkedJob({ ...job, dimensions: value }, decision))
    assert.throws(() => localReport(JSON.stringify({ ...report, dimensions: { ...dimensions, expected: value } }), decision))
  }
  for (const value of [undefined, '780', 0, -1, NaN, Infinity, null]) {
    const invalid = { ...expected, height: value }
    const current = { ...decision, measurements: invalid }
    assert.throws(() => checkedJob({ ...job, dimensions: invalid }, current))
    assert.throws(() => localReport(JSON.stringify({ ...report, dimensions: { ...dimensions, expected: invalid } }), current))
  }
  assert.throws(() => checkedJob(job, { ...decision, measurements: undefined }))
  assert.throws(() => localReport(JSON.stringify(report), { ...decision, measurements: undefined }))
})

test('Совпадение требует измерения обоих B3D и фиксированного допуска по каждой оси', () => {
  const read = patch => localReport(JSON.stringify({ ...report, dimensions: { ...dimensions, ...patch } }), decision)
  for (const side of ['reference', 'candidate']) {
    for (const axis of Object.keys(expected)) {
      for (const delta of [-0.00099, 0.00099]) {
        const actual = { ...expected, [axis]: expected[axis] + delta }
        assert.deepEqual(read({ [side]: actual }).dimensions[side], actual)
      }
      for (const value of [expected[axis] + 0.00101, expected[axis] - 0.00101, undefined, String(expected[axis]), null, 0, -1]) {
        assert.throws(() => read({ [side]: { ...expected, [axis]: value } }))
      }
    }
    for (const value of [undefined, null, [], measurements]) assert.throws(() => read({ [side]: value }))
  }
  for (const toleranceMm of [undefined, '0.001', 0.1, 0, 0.0001]) assert.throws(() => read({ toleranceMm }))
  for (const status of ['different', 'incomplete', null]) assert.throws(() => read({ status }))
  const raw = JSON.stringify(report)
  assert.throws(() => localReport(raw.replace('"width":', '"width":30,"width":'), decision))
  assert.throws(() => localReport(raw.replace('"depth":490.25', '"depth":1e999'), decision))
  assert.throws(() => localReport(JSON.stringify({ ...report, dimensions: undefined }), decision), /Скачайте новое задание/)
})

test('Сверка габаритов учитывает отклонение даже у двух одинаковых файлов, пропуск не становится нулём', () => {
  const wrong = { ...expected, depth: 480 }
  const read = (status, data, differences = 0) => localReport(JSON.stringify({ ...report, status,
    file: { ...check, differences }, dimensions: { ...dimensions, ...data } }), decision)
  const both = { status: 'different', candidate: wrong, reference: wrong }
  assert.deepEqual(read('different', both).dimensions, { ...dimensions, ...both })
  for (const side of ['reference', 'candidate']) {
    const partial = { status: 'incomplete', [side]: undefined }
    assert.equal(read('incomplete', partial).dimensions[side], undefined)
    assert.equal(read('different', partial, 1).dimensions.status, 'incomplete')
    assert.equal(read('different', { ...both, [side]: undefined }).dimensions.status, 'different')
    assert.throws(() => read('matched', partial))
    assert.throws(() => read('incomplete', { ...both, [side]: undefined }))
  }
  assert.throws(() => read('matched', both))
  assert.throws(() => read('incomplete', both))
  assert.throws(() => read('different', { status: 'different' }))
  assert.throws(() => read('incomplete', { status: 'incomplete' }))
})

test('Обе границы допуска включены без расширения интервала', () => {
  const expected = { ...measurements, depth: 20 }
  const specified = { width: expected.width, height: expected.height, depth: 20 }
  const read = depth => localReport(JSON.stringify({ ...report,
    dimensions: { ...dimensions, expected: specified, reference: specified, candidate: { ...specified, depth } },
  }), { ...decision, measurements: expected })
  for (const value of [19.999, 20.001]) assert.equal(read(value).status, 'matched')
  for (const value of [19.99899999999999, 20.00100000000001]) assert.throws(() => read(value))
})

test('Справка по контурам панелей не заменяет габариты изделия и не влияет на статус', () => {
  const panels = { ...expected, measured: 1, total: 1 }
  const read = (patch, status = 'incomplete') => localReport(JSON.stringify({ ...report, status,
    dimensions: { ...dimensions, status, ...patch },
  }), decision)
  for (const side of ['reference', 'candidate']) {
    const key = side + 'Panels'
    const partial = { [side]: undefined, [key]: panels }
    assert.deepEqual(read(partial).dimensions[key], panels)
    assert.throws(() => read(partial, 'matched'))
    assert.throws(() => read({ [key]: panels }, 'matched'))
    for (const value of [null, [], {}, { ...panels, measured: 2 }, { ...panels, text: 'Текст' }]) {
      assert.throws(() => read({ ...partial, [key]: value }))
    }
    for (const field of ['measured', 'total', 'width', 'height', 'depth']) {
      const invalid = [0, -1, null, undefined, '1']
      if (field === 'measured' || field === 'total') invalid.push(0.5, 1.5, Number.MAX_SAFE_INTEGER + 1)
      for (const value of invalid) assert.throws(() => read({ ...partial, [key]: { ...panels, [field]: value } }))
    }
  }
  const partial = { reference: undefined, candidate: undefined, referencePanels: panels, candidatePanels: { ...panels, height: 650 } }
  assert.equal(read(partial).status, 'incomplete')
  assert.throws(() => read(partial, 'different'))
})

test('Одинаковые SHA-256 требуют идентичных замеров и доступности данных независимо от допуска', () => {
  const expected = { width: 250, height: 80, depth: 20 }
  const current = { ...decision, measurements: { ...measurements, ...expected } }
  const read = (status, data) => localReport(JSON.stringify({ ...report, candidateSha256: referenceSha256, status,
    dimensions: { status, expected, toleranceMm: 0.001, ...data },
  }), current)
  const same = { reference: expected, candidate: expected }
  assert.equal(read('matched', same).status, 'matched')
  assert.equal(read('incomplete', {}).status, 'incomplete')
  const panels = { ...expected, measured: 1, total: 1 }
  assert.equal(read('incomplete', { referencePanels: panels, candidatePanels: panels }).status, 'incomplete')
  for (const side of ['reference', 'candidate']) {
    assert.throws(() => read('matched', { ...same, [side]: { ...expected, depth: 20.001 } }))
    assert.throws(() => read('different', { ...same, [side]: { ...expected, depth: 24 } }))
    assert.throws(() => read('incomplete', { [side]: expected }))
    assert.throws(() => read('incomplete', { [side + 'Panels']: panels }))
    assert.throws(() => read('incomplete', { ...same, [side]: undefined, [side + 'Panels']: panels }))
  }
  assert.throws(() => read('incomplete', { referencePanels: panels, candidatePanels: { ...panels, width: 200 } }))
})

test('Охват справки по панелям согласуется с числом панелей в каждом файле', () => {
  const panels = { ...expected, measured: 1, total: 1 }
  for (const [source, side, other] of [['reference', 'before', 'after'], ['candidate', 'after', 'before']]) {
    const read = (data, file = check) => localReport(JSON.stringify({ ...report, status: 'incomplete', file,
      dimensions: { ...dimensions, status: 'incomplete', [source]: undefined, [source + 'Panels']: data },
    }), decision)
    assert.throws(() => read({ ...panels, measured: 200, total: 200 }))
    assert.throws(() => read({ ...panels, total: 2 }))
    assert.throws(() => read(panels, { ...check, [side]: { ...summary, panels: 2 } }))
    assert.throws(() => read({ ...panels, total: 2 }, { ...check, issues: 1,
      [side]: { ...summary, issues: 0 }, [other]: { ...summary, issues: 1 } }))
    assert.equal(read(panels, { ...check, [other]: { ...summary, panels: 2 } }).status, 'incomplete')
  }
})

test('Отклоняет подмену привязки, неявный или противоречивый запрет выпуска и неверные отчёты', () => {
  for (const value of [
    { file: undefined }, { native: undefined }, { native: {} }, { native: { ...check, differences: 1 } },
    { file: { ...check, issues: 1 } }, { native: { ...check, after: { ...summary, objects: 6 } } },
    { native: { ...check, before: { ...summary, holes: undefined } } }, { file: { ...check, issues: -1 } },
    { physicalDrillingVerified: true }, { connectionsVerified: undefined }, { status: 'different' },
    { decisionId: 'other' }, { revisionId: 'other' }, { referenceSha256: candidateSha256 },
    { releaseAllowed: true }, { releaseAllowed: undefined }, { releaseAllowed: 0 },
    { candidateSha256: candidateSha256.toUpperCase() }, { candidateSha256: [candidateSha256] },
    { candidateSha256: '0' }, { status: 'prepared' }, { status: ['matched'] }, { status: '__proto__' },
  ]) assert.throws(() => localReport(JSON.stringify({ ...report, ...value }), decision))
  for (const raw of ['null', '[', '[]', '{"releaseAllowed":true,' + JSON.stringify(report).slice(1)]) {
    assert.throws(() => localReport(raw, decision))
  }
  for (const value of [{ confirmed: false }, { mode: 'parameters' }]) {
    assert.throws(() => localReport(JSON.stringify(report), { ...decision, ...value }))
  }
})

test('Противоречивый флаг выпуска, присадки или соединений блокирует отчёт на любой глубине', () => {
  for (const layer of ['file', 'native']) {
    for (const key of ['releaseAllowed', 'physicalDrillingVerified', 'connectionsVerified']) {
      for (const patch of [{ [key]: true }, { before: { ...summary, [key]: 'true' } }, { extra: [{ [key]: 1 }] }]) {
        const raw = JSON.stringify({ ...report, [layer]: { ...check, ...patch } })
        assert.throws(() => localReport(raw, decision))
      }
    }
  }
})

test('Отчёт не может утверждать совпадение при противоречии в счётчиках или несостоявшейся замене', () => {
  for (const patch of [{ panels: 0 }, { holes: 0 }, { panels: 5 }, { holeOwners: 3 }]) {
    const counts = { ...summary, ...patch }
    const layer = { ...check, before: counts, after: counts }
    assert.throws(() => localReport(JSON.stringify({ ...report, file: layer, native: layer }), decision))
  }
  for (const patch of [{ counts: { Mat: 1 } }, { findings: [{ code: 'B3D_MATERIAL' }] }]) {
    assert.throws(() => localReport(JSON.stringify({ ...report, file: { ...check, ...patch } }), decision))
  }
  const changed = { ...decision, material: { uid: 15, expected: 'Декор А' } }
  assert.throws(() => localReport(JSON.stringify({ ...report, candidateSha256: referenceSha256 }), changed))
})

test('Принимает сводку из compare для синтетического B3D', async () => {
  const { compareChecks } = await tsImport('../../scripts/approval3d/native.mjs', import.meta.url)
  const { compareApprovalB3d } = await tsImport('../../packages/web-model/src/approval-b3d.ts', import.meta.url)
  const reference = makeWorkshopB3dFixture({ references: 1, omittedCuts: 0 })
  const file = compareApprovalB3d({ reference, candidate: reference })
  const referenceSha256 = createHash('sha256').update(reference).digest('hex')
  const current = { ...decision, referenceSha256 }
  const raw = { ...binding, referenceSha256, candidateSha256: referenceSha256 }
  for (const native of [undefined, { ...check, identity: file.identity }]) {
    const sizes = { expected, reference: expected, candidate: expected }
    const summary = localReport(JSON.stringify({ ...raw, ...compareChecks(file, native, sizes) }), current)
    assert.equal(summary.status, native ? 'matched' : 'incomplete')
    assert.deepEqual(summary.dimensions, dimensions)
    const wrong = { ...expected, height: 790 }
    const mismatch = compareChecks(file, native, { ...sizes, reference: wrong, candidate: wrong })
    assert.equal(localReport(JSON.stringify({ ...raw, ...mismatch }), current).status, 'different')
  }
})

test('Одинаковые B3D с неверной глубиной дают читаемый отрицательный отчёт prepare и compare', async t => {
  const { execute } = await tsImport('../../scripts/approval3d/native.mjs', import.meta.url)
  const root = await mkdtemp(join(tmpdir(), 'engineering-ui-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bytes = makeCatalogMeshB3dFixture({ root: true, rectangular: true })
  const referenceSha256 = createHash('sha256').update(bytes).digest('hex')
  const revisionId = randomUUID(), decisionId = randomUUID()
  const dimensions = { width: 250, depth: 25.0001, height: 80 }
  const current = { ...decision, id: decisionId, revisionId, referenceSha256, measurements: { ...measurements, ...dimensions } }
  const spec = checkedJob({ ...job, decisionId, revisionId, dimensions, referenceSha256 }, current)
  const args = ['job.json', 'a.b3d', 'b.b3d'].map(name => join(root, name))
  await writeFile(args[0], JSON.stringify(spec))
  for (const path of args.slice(1)) await writeFile(path, bytes)
  for (const raw of [await execute('compare', ...args), await execute('prepare', ...args, join(root, 'package'))]) {
    const summary = localReport(JSON.stringify(raw), current)
    assert.equal(summary.status, 'different')
    assert.equal(summary.differences, 0)
    assert.equal(summary.dimensions.reference.depth, 20)
    assert.equal(summary.dimensions.candidate.depth, 20)
    assert.equal(summary.dimensions.expected.depth, 25.0001)
  }
  // В дереве две панели, но в сводке доступна только панель с корректным UID.
  const partial = makeCatalogMeshB3dFixture({ root: true, rectangular: true, edit(model) {
    const extra = structuredClone(model.children[0])
    extra.children.find(field => field.name === 'ID').value = 0
    model.children.push(extra)
  } })
  const hash = createHash('sha256').update(partial).digest('hex')
  for (const path of args.slice(1)) await writeFile(path, partial)
  await writeFile(args[0], JSON.stringify({ ...spec, referenceSha256: hash }))
  const raw = await execute('compare', ...args)
  assert.ok(raw.file.issues > 0)
  assert.equal(raw.file.after.panels, 1)
  const result = localReport(JSON.stringify(raw), { ...current, referenceSha256: hash })
  assert.equal(result.status, 'incomplete')
  assert.equal(result.dimensions.referencePanels.total, 2)
  assert.equal(result.dimensions.candidatePanels.measured, 1)
})

test('Задание скачивается только для точного текущего решения с выбранной заменой', () => {
  const material = { uid: 15, expected: 'Декор А' }
  assert.deepEqual(checkedJob(job, decision), job)
  assert.deepEqual(checkedJob({ ...job, material }, { ...decision, material }), { ...job, material })
  for (const value of [{ decisionId: 'other' }, { revisionId: 'other' }, { referenceSha256: candidateSha256 },
    { confirmed: false }, { version: 2 }, { material }, { unexpected: 'Текст' }]) {
    assert.throws(() => checkedJob({ ...job, ...value }, decision))
  }
  assert.throws(() => checkedJob(job, { ...decision, material }))
  assert.throws(() => checkedJob({ ...job, material }, { ...decision, material: { ...material, uid: 9 } }))
  assert.throws(() => checkedJob({ ...job, material }, { ...decision, material: { ...material, expected: 'Другое' } }))
})

test('Браузер вычисляет SHA-256 по байтам B3D и отсекает лишний размер до чтения', async () => {
  const model = makeWorkshopB3dFixture({})
  assert.equal(await referenceHash(new File([model], 'sample.B3D')), createHash('sha256').update(model).digest('hex'))
  await assert.rejects(referenceHash(new File(['BZ85 imitation'], 'sample.b3d')))
  await assert.rejects(referenceHash(new File(['BZ80'], 'old.b3d')), /BZ85 средствами БАЗИСа/)
  await assert.rejects(referenceHash(new File([], 'empty.b3d')))
  await assert.rejects(referenceHash(new File(['abc'], 'sample.json')))
  let read = false
  await assert.rejects(referenceHash({ name: 'sample.b3d', size: 250 * 1024 ** 2 + 1,
    arrayBuffer() { read = true; return new ArrayBuffer(0) } }))
  assert.equal(read, false)
})
