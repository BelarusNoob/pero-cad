import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { tsImport } from 'tsx/esm/api'
import { jointJob, makeJointFixture } from '../../scripts/acceptance/fixtures/approval-joints.mjs'

const cli = 'scripts/approval3d/native.mjs'
const { execute } = await tsImport('../../' + cli, import.meta.url)
const hidden = 'ПриватныйТекст'

async function inputs(t) {
  const dir = await mkdtemp(join(tmpdir(), hidden))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'пара.B3D'), job = join(dir, 'стык.JSON')
  const bytes = makeJointFixture({ edit(model) {
    model.children[0].children.find(field => field.name === 'Name').value = hidden
  } })
  const spec = { ...jointJob(bytes), revisionId: randomUUID(), decisionId: randomUUID() }
  await writeFile(file, bytes)
  await writeFile(job, JSON.stringify(spec))
  return { dir, file, job, spec, args: [job, file, file] }
}

function run(code, ...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', cli, 'joints', ...args],
    { encoding: 'utf8', timeout: 30000 })
  assert.equal(stderr, '')
  assert.ok(!stdout.includes(hidden))
  assert.equal(status, code, stdout)
  const report = JSON.parse(stdout)
  assert.equal(report.releaseAllowed, false)
  assert.equal(report.physicalDrillingVerified, false)
  assert.equal(report.connectionsVerified, false)
  assert.equal(report.materialCompatibilityVerified, false)
  assert.ok(Array.isArray(report.placements))
  return report
}

test('joints возвращает JSON и коды 0, 1, 2 без создания файлов и без вывода имён', async t => {
  const { args, dir, spec, job } = await inputs(t)
  const before = await readdir(dir)
  const report = run(0, ...args)
  assert.equal(report.status, 'matched')
  for (const key of ['revisionId', 'decisionId', 'referenceSha256', 'candidateSha256']) assert.equal(report[key], spec[key])
  assert.equal(report.placements[0].measurement.secondaryStart, 'edge')
  spec.placements[0].entry[1] += 1
  await writeFile(job, JSON.stringify(spec))
  assert.equal(run(1, ...args).status, 'different')
  spec.candidateSha256 = 'f'.repeat(64)
  await writeFile(job, JSON.stringify(spec))
  assert.equal(run(2, ...args).status, 'incomplete')
  assert.deepEqual(await readdir(dir), before)
})

test('joints принимает только своё задание UTF-8 и два локальных B3D', async t => {
  const { job, file, dir, spec, args } = await inputs(t)
  assert.equal((await execute('joints', ...args)).status, 'matched')
  const invalid = async (...paths) => {
    const report = await execute('joints', ...paths)
    assert.equal(report.status, 'incomplete')
    assert.equal(report.materialCompatibilityVerified, false)
    assert.deepEqual(report.placements, [])
    assert.ok(!JSON.stringify(report).includes(hidden))
  }
  assert.equal((await execute('compare', ...args)).status, 'incomplete')
  await invalid(...args, hidden)
  await invalid(job, file)
  await invalid(job, job, file)
  await invalid(file, file, file)
  await invalid(job, file, '\\\\server\\share\\input.b3d')
  await invalid(job, file + ':stream.b3d', file)
  const path = join(dir, 'link.b3d')
  try {
    await symlink(file, path)
    await invalid(job, file, path)
  } catch (error) {
    if (error.code !== 'EPERM') throw error
  }
  const text = JSON.stringify(spec)
  for (const bad of [Buffer.of(0xff), hidden, text.padEnd(256 * 1024 + 1),
    text.replace('"ownerUid":702', '"ownerUid":702.0000000000000001'), text.replace('"entry"', '"\\u0065ntry":[],"entry"'),
    JSON.stringify({ version: 1, confirmed: true, referenceSha256: spec.referenceSha256 })]) {
    await writeFile(job, bad)
    await invalid(...args)
  }
})
