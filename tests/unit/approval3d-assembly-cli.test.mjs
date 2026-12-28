import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs'
import { compile } from '../../scripts/approval3d/geometry.mjs'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const executable = process.env.BAZIS_B3D_EXPORTER || join(cwd, 'crates/b3d-export/target/release',
  process.platform === 'win32' ? 'pero-b3d-export.exe' : 'pero-b3d-export')
const native = {skip: !(process.env.BAZIS_B3D_EXPORTER || existsSync(executable)) && 'Требуется собранный экспортёр B3D'}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const write = (file, data) => writeFileSync(file, '\uFEFF' + JSON.stringify(data))

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'pero-assembly-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const folder = join(root, 'Закрытый проект', 'v002')
  const destination = join(root, 'Копии')
  mkdirSync(folder, {recursive: true})
  mkdirSync(destination)
  const spec = {name: 'Пробный корпус', size: [720, 812, 450],
    cabinets: [{id: 'cab', thickness: 18, size: [710, 792, 450], origin: [5, 0, 0], sections: [{rows: [{kind: 'open'}]}]}],
    parts: [{id: 'lid', name: 'Столешница', material: 'oak', size: [720, 20, 450], min: [0, 792, 0]}]}
  const scene = compile(spec)
  const metadata = {version: 'v002', name: scene.name, sources: [], createdAt: new Date().toISOString(), note: 'Закрытые сведения'}
  for (const [file, value] of Object.entries({metadata, spec, scene})) write(join(folder, file + '.json'), value)
  const requirements = join(folder, 'requirements.json')
  write(requirements, {width: 720, height: 812, depth: 450, carcassThicknessMm: 18})
  const reference = join(root, 'образец.b3d')
  const bytes = makeAssemblyFixture()
  writeFileSync(reference, bytes)
  const job = join(root, 'выбор.json')
  const initial = {version: 1, referenceSha256: sha(bytes)}
  write(job, initial)
  const output = join(destination, 'ПРОВЕРКА-корпус.b3d')
  const preview = ['preview', folder, reference, job]
  const build = ['build', folder, reference, job, output, requirements]
  return {root, folder, reference, job, output, requirements, initial, preview, build}
}

function run(args, failure = false, setup = '') {
  const preload = setup ? ['--import', 'data:text/javascript,' + encodeURIComponent(setup)] : []
  const result = spawnSync(process.execPath, ['--import', 'tsx', ...preload, 'scripts/approval3d/assembly.mjs', ...args], {
    cwd, encoding: 'utf8', env: {...process.env, BAZIS_B3D_EXPORTER: executable}, timeout: 30000,
  })
  assert.equal(result.status, failure ? 1 : 0, result.stderr + result.stdout)
  assert.equal(failure ? result.stdout : result.stderr, '')
  const text = result.stderr || result.stdout
  assert.doesNotMatch(text, /pero-assembly-|Закрыт|node_modules|\.exe|[\\/]src[\\/]/u)
  return failure ? JSON.parse(text).error : JSON.parse(text)
}

function choose({preview, initial, job}) {
  const report = run(preview)
  assert.equal(report.status, 'incomplete')
  assert.equal(report.kind, 'approval-assembly')
  assert.equal(report.pairs.length, 4)
  assert.equal(report.samples.length, 1)
  assert.ok(!('bytes' in report) && !('planSha256' in report))
  const [{ownerUid, faceUid, edgeUid}] = report.samples
  const targets = report.pairs.filter(p => p.edgeRole === 'base')
    .map(({cabinetId, faceId, edgeId}) => ({cabinetId, faceId, edgeId}))
  const query = {...initial, sketchSha256: report.sketchSha256, sample: {ownerUid, faceUid, edgeUid},
    offsets: {startMm: 87.125, endMm: 72.5}, targets}
  write(job, query)
  const plan = run(preview)
  assert.equal(plan.status, 'review', plan.issues.join(' '))
  assert.match(plan.planSha256, /^[0-9a-f]{64}$/u)
  assert.equal(plan.joints.checked, 4)
  assert.ok(!('bytes' in plan))
  const confirmation = {...query, confirmed: true, materialConfirmed: true, planSha256: plan.planSha256}
  write(job, confirmation)
  return {query, confirmation, plan}
}

test('объясняет команды, выбор по отчёту и подтверждение материалов', () => {
  const help = run(['--help'])
  assert.match(help.preview, /preview.*reference\.b3d.*plan\.json/u)
  assert.match(help.build, /build.*confirmation\.json.*ПРОВЕРКА-/u)
  assert.match(JSON.stringify(help), /referenceSha256.*sample.*targets.*materialConfirmed/su)
})

test('запрещает неоднозначное задание, серверную привязку и неточные замеры', t => {
  const {job, initial, preview, requirements} = workspace(t)
  for (const text of [
    JSON.stringify(initial).replace('"version"', '"vers\\u0069on":2,"version"'),
    JSON.stringify({...initial, sketchSha256: '0'.repeat(64), offsets: {startMm: 41}}).replace(':41}', ':41.000000000000001}'),
  ]) {
    writeFileSync(job, text)
    assert.match(run(preview, true), /задани/iu)
  }
  write(job, {...initial, revisionId: randomUUID(), decisionId: randomUUID()})
  assert.match(run(preview, true), /локальн|сайт/iu)
  write(job, initial)
  const form = readFileSync(requirements, 'utf8')
  for (const value of ['720.00000000000001', '700,"width":720']) {
    writeFileSync(requirements, form.replace('720', value))
    assert.match(run(preview, true), /JSON|числ|замер/iu)
  }
  writeFileSync(job, ' '.repeat(256 * 1024 + 1))
  assert.match(run(preview, true), /размер/iu)
})

test('не пропускает повреждённый JSON, превышение лимита образца и отсутствие замеров', t => {
  const {job, initial, preview, requirements, reference} = workspace(t)
  writeFileSync(job, Buffer.from([255]))
  assert.match(run(preview, true), /UTF-8/iu)
  write(job, initial)
  const original = readFileSync(reference)
  truncateSync(reference, 32 * 1024 * 1024 + 1)
  assert.match(run(preview, true), /32 МиБ/iu)
  writeFileSync(reference, original)
  rmSync(requirements)
  assert.match(run(preview, true), /requirements\.json/iu)
})

test('блокирует ссылки, потоки и выдачу в папку редакции или под занятым именем', t => {
  const {root, folder, job, output, preview, build} = workspace(t)
  const alias = join(root, 'ссылка')
  symlinkSync(dirname(output), alias, 'junction')
  for (const path of ['ПРОВЕРКА-файл.b3d', join(root, 'ЭСКИЗ-файл.b3d'), join(folder, 'ПРОВЕРКА-1.b3d'),
    join(alias, 'ПРОВЕРКА-1.b3d'), join(root, 'ПРОВЕРКА-а:поток.b3d'), '//host/ПРОВЕРКА-1.b3d']) {
    assert.match(run([...build.slice(0, 4), path], true), /редакц|путь|имя|ссыл/iu)
  }
  assert.deepEqual(readdirSync(dirname(output)), [])
  writeFileSync(output, 'Эталон')
  assert.match(run(build, true), /существует|занят/iu)
  assert.equal(readFileSync(output, 'utf8'), 'Эталон')
  assert.match(run(['preview', folder, join(alias, 'ПРОВЕРКА-корпус.b3d'), job], true), /ссыл/iu)
  assert.match(run([...preview, 'file:///форма.json'], true), /ссыл|путь/iu)
})

test('выдаёт точную отдельную копию для подтверждённого плана только после повторной проверки', native, t => {
  const w = workspace(t)
  const {folder, job, output, preview, build, reference} = w
  const snapshot = () => [readFileSync(reference), ...readdirSync(folder).map(f => readFileSync(join(folder, f)))]
  const before = snapshot()
  const {query, confirmation, plan} = choose(w)
  assert.deepEqual(readdirSync(dirname(output)), [])
  assert.match(run(preview, true), /задани/iu)
  write(job, {...query, offsets: {startMm: 700}})
  const blocked = run(preview)
  assert.equal(blocked.status, 'incomplete')
  assert.ok(blocked.issues.some(issue => /отступ/iu.test(issue)))
  assert.ok(!blocked.planSha256 && !blocked.candidateSha256)
  for (const input of [query, {...confirmation, materialConfirmed: false},
    {...confirmation, offsets: {startMm: 87.126, endMm: 72.5}}, {...confirmation, referenceSha256: '0'.repeat(64)}]) {
    write(job, input)
    assert.match(run(build, true), /задани|план|отпечаток/iu)
    assert.equal(existsSync(output), false)
  }
  write(job, confirmation)
  writeFileSync(join(dirname(output), 'другая.b3d'), 'Сохранить')
  const report = run(build)
  assert.deepEqual(report, plan)
  const bytes = readFileSync(output)
  assert.equal(bytes.subarray(0, 4).toString(), 'BZ85')
  assert.equal(sha(bytes), report.candidateSha256)
  for (const key of ['releaseAllowed', 'connectionsVerified', 'materialCompatibilityVerified', 'physicalDrillingVerified'])
    assert.equal(report[key], false)
  assert.deepEqual(snapshot(), before)
})

test('не принимает локальную привязку в задании или вместе с решением сайта', async t => {
  const {folder, job, preview, initial, reference} = workspace(t)
  const localRevisionSha256 = 'f'.repeat(64)
  write(job, {...initial, localRevisionSha256})
  assert.match(run(preview, true), /задани/iu)
  const {previewApprovalAssembly} = await tsImport('../../apps/api/src/web/approval3d-assembly.ts', import.meta.url)
  const read = key => JSON.parse(readFileSync(join(folder, key + '.json'), 'utf8').slice(1))
  const input = {spec: read('spec'), scene: read('scene'), requirements: read('requirements')}
  const ids = {revisionId: randomUUID(), decisionId: randomUUID()}
  let called = false
  const unexpected = async () => { called = true; return Buffer.alloc(0) }
  for (const [extra, request] of [[{localRevisionSha256: 'abc'}, initial], [{localRevisionSha256, ...ids}, {...initial, ...ids}]]) {
    await assert.rejects(previewApprovalAssembly({...input, ...extra}, readFileSync(reference), request, unexpected),
      {statusCode: 422})
    assert.equal(called, false)
  }
})

test('привязывает план к папке проекта, версии и полным метаданным даже при одинаковых байтах B3D', native, t => {
  const w = workspace(t)
  const {folder, job, build, preview, output, root} = w
  const {query, confirmation, plan} = choose(w)
  const file = join(folder, 'metadata.json')
  const metadata = JSON.parse(readFileSync(file, 'utf8').slice(1))
  const refuse = directory => {
    assert.match(run(['build', directory, ...build.slice(2, 5)], true), /план|редакц/iu)
    assert.equal(existsSync(output), false)
  }
  const copy = directory => {
    mkdirSync(directory, {recursive: true})
    for (const name of readdirSync(folder)) writeFileSync(join(directory, name), readFileSync(join(folder, name)))
  }
  const other = join(root, 'Закрытый проект 2', 'v002')
  copy(other)
  refuse(other)
  const sibling = join(dirname(folder), 'v003')
  copy(sibling)
  write(join(sibling, 'metadata.json'), {...metadata, version: 'v003'})
  refuse(sibling)
  write(file, {...metadata, createdAt: new Date(0).toISOString()})
  refuse(folder)
  write(file, {...metadata, sources: ['Закрытый источник']})
  refuse(folder)
  write(file, metadata)
  const moved = join(root, 'Перенесённый проект')
  renameSync(dirname(folder), moved)
  refuse(join(moved, 'v002'))
  write(job, query)
  const updated = run(['preview', join(moved, 'v002'), ...preview.slice(2)])
  assert.notEqual(updated.planSha256, plan.planSha256)
  assert.deepEqual({...updated, planSha256: plan.planSha256}, plan)
  assert.doesNotMatch(JSON.stringify(updated), /localRevisionSha256|Перенесённый|createdAt|sources/u)
  write(job, confirmation)
  renameSync(moved, dirname(folder))
  assert.deepEqual(run(build), plan)
})

test('повторно проверяет задание, образец и папку перед выдачей', native, t => {
  const w = workspace(t)
  const {job, reference, build, output, root} = w
  choose(w)
  const destination = dirname(output)
  const compete = action => run(build, true, [
    "import child from 'node:child_process'",
    "import { writeFileSync, renameSync, mkdirSync } from 'node:fs'",
    "import { syncBuiltinESMExports } from 'node:module'",
    'const spawn = child.spawn',
    'child.spawn = (...args) => {',
    '  const handle = spawn(...args)',
    '  if (args[0] === process.env.BAZIS_B3D_EXPORTER) {', action, '  }',
    '  return handle',
    '}',
    'syncBuiltinESMExports()',
  ].join('\n'))
  for (const file of [job, reference]) {
    const bytes = readFileSync(file)
    assert.match(compete('writeFileSync(' + JSON.stringify(file) + ', "Другая запись")'), /измен/iu)
    assert.deepEqual(readdirSync(destination), [])
    writeFileSync(file, bytes)
  }
  const moved = join(root, 'Прежняя папка')
  assert.match(compete('renameSync(' + JSON.stringify(destination) + ', ' + JSON.stringify(moved) + ')\n' +
    'mkdirSync(' + JSON.stringify(destination) + ')'), /измен/iu)
  assert.deepEqual(readdirSync(destination), [])
  assert.deepEqual(readdirSync(moved), [])
})
