import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { compile } from '../../scripts/approval3d/geometry.mjs'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const executable = process.env.BAZIS_B3D_EXPORTER || join(cwd, 'crates/b3d-export/target/release',
  process.platform === 'win32' ? 'pero-b3d-export.exe' : 'pero-b3d-export')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function run(args, failure = false) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/assembly.mjs', ...args], {
    cwd, encoding: 'utf8', env: {...process.env, BAZIS_B3D_EXPORTER: executable}, timeout: 30000,
  })
  assert.equal(result.status, failure ? 1 : 0, result.stderr + result.stdout)
  assert.equal(failure ? result.stdout : result.stderr, '')
  return failure ? JSON.parse(result.stderr).error : JSON.parse(result.stdout)
}

test('объясняет отдельное подтверждение габарита только у подходящего образца', () => {
  assert.match(run(['--help']).steps.join(' '), /acceptsEnvelope.*diameterMm.*projectionMm.*insertionMm.*confirmed/su)
})

test('выдаёт сборку без сетки только после подтверждения тех же размеров, стыков и материала',
  {skip: !existsSync(executable) && 'Требуется собранный экспортёр B3D'}, async t => {
    const {makeEnvelopeFixture, envelopeSample, manualEnvelope} =
      await tsImport('../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.ts', import.meta.url)
    const root = mkdtempSync(join(tmpdir(), 'pero-envelope-'))
    t.after(() => rmSync(root, {recursive: true, force: true}))
    const folder = join(root, 'v001')
    mkdirSync(folder)
    const spec = {name: 'Cabinet', size: [720, 812, 450], cabinets: [
      {id: 'box', thickness: 16, handle: 'none', sections: [{rows: [{kind: 'drawer', count: 2}]}]},
    ]}
    const scene = compile(spec)
    const metadata = {version: 'v001', name: scene.name, sources: [], createdAt: new Date().toISOString()}
    const requirements = {width: 720, height: 812, depth: 450, carcassThicknessMm: 16}
    for (const [file, value] of Object.entries({metadata, spec, scene, requirements}))
      writeFileSync(join(folder, file + '.json'), JSON.stringify(value))
    const bytes = makeEnvelopeFixture()
    const reference = join(root, 'reference.b3d'), job = join(root, 'job.json'), output = join(root, 'ПРОВЕРКА-1.b3d')
    writeFileSync(reference, bytes)
    const write = data => writeFileSync(job, JSON.stringify(data))
    const preview = ['preview', folder, reference, job], build = ['build', folder, reference, job, output]
    const initial = {version: 1, referenceSha256: sha(bytes)}
    write(initial)
    const first = run(preview)
    assert.equal(first.samples.find(s => s.ownerUid === envelopeSample.ownerUid)?.acceptsEnvelope, true)
    const selection = {...initial, sketchSha256: first.sketchSha256, sample: envelopeSample,
      targets: [{cabinetId: 'box', faceId: 'box.left', edgeId: 'box.base'}], offsets: {startMm: 68.5000009}}
    write(selection)
    const blocked = run(preview)
    assert.equal(blocked.status, 'incomplete')
    assert.ok(!blocked.planSha256 && !blocked.envelope)
    assert.ok(!('offsets' in blocked))
    const query = {...selection, envelope: manualEnvelope}
    write(query)
    const plan = run(preview)
    assert.equal(plan.status, 'review', plan.issues.join(' '))
    assert.deepEqual(plan.envelope, manualEnvelope)
    assert.deepEqual(plan.offsets, selection.offsets)
    assert.equal(plan.joints.placements[0].hasMesh, false)
    const confirmation = {...query, confirmed: true, materialConfirmed: true, planSha256: plan.planSha256}
    for (const attempt of [query, {...confirmation, materialConfirmed: false},
      {...confirmation, offsets: {startMm: 68.5}},
      {...confirmation, envelope: {...manualEnvelope, insertionMm: 36}}]) {
      write(attempt)
      assert.match(run(build, true), /задани|план/iu)
      assert.equal(existsSync(output), false)
    }
    write(confirmation)
    assert.deepEqual(run(build), plan)
    const result = readFileSync(output)
    assert.equal(sha(result), plan.candidateSha256)
    assert.equal(plan.joints.candidateSha256, plan.candidateSha256)
    const {readApproval} = await tsImport('../../packages/web-model/src/approval-b3d-model.ts', import.meta.url)
    const {members} = readApproval(result, 'projection')
    const animations = [...members.values()].flatMap(({node}) => node.children.filter(child => child.name === 'Anim'))
    assert.deepEqual(animations.map(a => a.children.find(child => child.name === 'AnimType')?.value), [2, 2])
    assert.equal(plan.releaseAllowed, false)
  })
