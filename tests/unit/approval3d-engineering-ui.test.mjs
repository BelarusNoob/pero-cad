import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { tsImport } from 'tsx/esm/api'
import { makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs'

const { localReport, checkedJob, referenceHash } = await tsImport(
  '../../apps/web/src/approval3d-engineering-files.ts', import.meta.url)
const referenceSha256 = 'a'.repeat(64), candidateSha256 = 'b'.repeat(64)
const decision = { id: 'decision', revisionId: 'revision', mode: 'reference', confirmed: true, referenceSha256 }
const binding = { decisionId: decision.id, revisionId: decision.revisionId, referenceSha256 }
const summary = { objects: 4, panels: 1, butts: 0, cuts: 0, holes: 1, holeOwners: 1 }
const check = { before: summary, after: summary, differences: 0, issues: 0, findings: [] }
const report = { ...binding, candidateSha256, status: 'matched', releaseAllowed: false,
  physicalDrillingVerified: false, connectionsVerified: false, file: check, native: check }
const job = { ...binding, version: 1, confirmed: true }

test('Из отчёта остаются только сводка счётчиков, статус из словаря и хеш проверяемой модели', () => {
  for (const status of ['matched', 'different', 'incomplete']) {
    const differences = status === 'different' ? 1 : 0
    const raw = { ...report, status, message: 'Скрытый текст', file: { ...check, differences },
      native: status === 'incomplete' ? undefined : check }
    assert.deepEqual(localReport(JSON.stringify(raw), decision), { status, candidateSha256,
      panels: 1, holes: 1, differences, issues: 0 })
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
    const summary = localReport(JSON.stringify({ ...raw, ...compareChecks(file, native) }), current)
    assert.equal(summary.status, native ? 'matched' : 'incomplete')
  }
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
