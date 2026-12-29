import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { compile } from '../../scripts/approval3d/geometry.mjs'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const executable = process.env.BAZIS_B3D_EXPORTER ?? join(cwd, 'crates/b3d-export/target/release',
  process.platform === 'win32' ? 'pero-b3d-export.exe' : 'pero-b3d-export')
const hasExporter = Boolean(process.env.BAZIS_B3D_EXPORTER || existsSync(executable))
const native = {skip: !hasExporter && 'Требуется собранный экспортёр B3D'}
const write = (file, data) => writeFileSync(file, '\uFEFF' + JSON.stringify(data))

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'pero-sketch-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const folder = join(root, 'Закрытый проект', 'v002')
  mkdirSync(folder, {recursive: true})
  const spec = {
    name: 'Шкаф', size: [600, 720, 400], questions: ['Закрытый вопрос'],
    cabinets: [{id: 'cab', front: 'white', sections: [{rows: [{kind: 'door', shelves: 1}]}]}],
  }
  const scene = compile(spec)
  const metadata = {version: 'v002', name: scene.name, sources: [], createdAt: new Date().toISOString(), note: 'Закрытая заметка'}
  for (const [file, value] of Object.entries({metadata, spec, scene})) write(join(folder, file + '.json'), value)
  const output = join(root, 'ЭСКИЗ-образец.b3d')
  const requirements = join(root, 'замеры.json')
  write(requirements, {width: 600, doors: 1})
  return {root, folder, output, requirements, scene, metadata}
}

function run(args, {failure = true, exporter = hasExporter ? executable : '', preload = []} = {}) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', ...preload, 'scripts/approval3d/sketch.mjs', ...args], {
    cwd, encoding: 'utf8', env: {...process.env, BAZIS_B3D_EXPORTER: exporter}, timeout: 30000,
  })
  assert.equal(result.status, failure ? 1 : 0, result.stderr + result.stdout)
  assert.equal(failure ? result.stdout : result.stderr, '')
  const text = result.stderr || result.stdout
  assert.doesNotMatch(text, /pero-sketch-|Закрыт|node_modules|\.exe|[\\/]src[\\/]/u)
  return failure ? JSON.parse(text).error : JSON.parse(text)
}

test('скрывает локальные данные и требует новое абсолютное имя эскиза вне редакций', t => {
  const {root, folder, output} = workspace(t)
  const other = join(root, 'v001', 'сверка')
  mkdirSync(other, {recursive: true})
  const alias = join(root, 'ссылка')
  symlinkSync(other, alias, 'junction')
  for (const path of ['ЭСКИЗ-файл.b3d', join(root, 'эталон.b3d'), join(folder, 'ЭСКИЗ-1.b3d'),
    join(other, 'ЭСКИЗ-1.b3d'), join(alias, 'ЭСКИЗ-1.b3d'), join(root, 'ЭСКИЗ-1:поток.b3d'), '//host/ЭСКИЗ-1.b3d']) {
    assert.match(run([folder, path]), /папк|путь|имя|ссыл|эскиз/iu)
  }
  assert.deepEqual(readdirSync(other), [])
  writeFileSync(output, 'Эталон')
  assert.match(run([folder, output]), /существует|занят/iu)
  assert.equal(readFileSync(output, 'utf8'), 'Эталон')
})

test('запрещает переход через ссылку к редакции, независимому заданию и программе', t => {
  const {root, folder, output, requirements} = workspace(t)
  const alias = join(root, 'переход')
  symlinkSync(dirname(folder), alias, 'junction')
  assert.match(run([join(alias, 'v002'), output]), /ссыл/iu)
  write(join(dirname(folder), 'замеры.json'), {doors: 1})
  assert.match(run([folder, output, join(alias, 'замеры.json')]), /ссыл/iu)
  assert.match(run([folder, output], {exporter: join(alias, 'замеры.json')}), /экспорт/iu)
  writeFileSync(requirements, ' '.repeat(65537))
  assert.match(run([folder, output, requirements]), /размер/iu)
  assert.equal(existsSync(output), false)
})

test('отклоняет чужую редакцию, изменённый цвет, неверный замер и недоступный экспортёр до записи', t => {
  const {folder, output, root, scene, metadata, requirements} = workspace(t)
  const saved = join(folder, 'metadata.json')
  write(saved, {...metadata, version: 'v001'})
  assert.match(run([folder, output]), /редакц/iu)
  write(saved, metadata)
  const altered = structuredClone(scene)
  altered.materials.white.color = '#123456'
  write(join(folder, 'scene.json'), altered)
  assert.match(run([folder, output]), /сцен|редакц/iu)
  write(join(folder, 'scene.json'), scene)
  write(requirements, {doors: 2})
  assert.match(run([folder, output, requirements]), /требован|створ|замер/iu)
  assert.match(run([folder, output], {exporter: join(root, 'Закрытая папка', 'pero-b3d-export.exe')}), /экспорт/iu)
  assert.equal(existsSync(output), false)
})

test('сбой запущенной программы не раскрывает её диагностику и не оставляет файла', t => {
  const {folder, output} = workspace(t)
  // Node отвергнет отсутствующий входной файл и напечатает полный путь в stderr.
  assert.match(run([folder, output], {exporter: process.execPath}), /экспорт|B3D/iu)
  assert.equal(existsSync(output), false)
})

test('выдаёт только отчёт о проверенном B3D и оставляет редакцию неизменной', native, async t => {
  const {folder, output, scene, requirements} = workspace(t)
  const snapshot = () => readdirSync(folder).map(name => readFileSync(join(folder, name)))
  const before = snapshot()
  const report = run([folder, output, requirements], {failure: false})
  const bytes = readFileSync(output)
  assert.equal(bytes.subarray(0, 4).toString(), 'BZ85')
  assert.equal(report.sha256, createHash('sha256').update(bytes).digest('hex'))
  assert.equal(report.kind, 'approval-sketch')
  for (const key of ['releaseAllowed', 'connectionsVerified', 'physicalDrillingVerified']) assert.equal(report[key], false)
  assert.deepEqual(report.dimensions, {width: 600, height: 720, depth: 400})
  assert.equal(report.parts, scene.parts.length)
  assert.equal(report.motions, 1)
  const {readApproval} = await tsImport('../../packages/web-model/src/approval-b3d-model.ts', import.meta.url)
  const {members} = readApproval(bytes, 'measurement')
  const moves = [...members.values()].flatMap(({node}) => node.children.filter(child => child.name === 'Anim'))
  assert.equal(moves.length, report.motions)
  assert.equal(moves[0].children.find(child => child.name === 'AnimType')?.value, 1)
  assert.ok(report.warnings.length)
  assert.deepEqual(snapshot(), before)
})

test('редакция штатного build выгружается с ручкой и её выступом без отдельного задания', native, t => {
  const {root, output} = workspace(t)
  const source = join(root, 'исходник.json')
  write(source, {
    name: 'Шкаф', size: [600, 720, 400],
    cabinets: [{id: 'cab', handle: 'knob', sections: [{rows: [{kind: 'door'}]}]}],
  })
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/cli.mjs',
    'build', source, join(root, 'Модели')], {cwd, encoding: 'utf8', timeout: 30000})
  assert.equal(result.status, 0, result.stderr)
  const report = run([JSON.parse(result.stdout).directory, output], {failure: false})
  assert.equal(report.dimensions.depth, 429)
  assert.equal(report.details.turnedProfiles, 1)
  assert.equal(report.details.solids, 2)
})

test('если во время экспорта заняли имя или заменили исходник, результат не публикуется', native, t => {
  const {root, folder, output} = workspace(t)
  // Вставляем конкурирующую запись в момент запуска настоящего экспортёра.
  const compete = file => {
    const setup = `
      import child from 'node:child_process'
      import { writeFileSync } from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const spawn = child.spawn
      child.spawn = (...args) => {
        const handle = spawn(...args)
        if (args[0] === process.env.BAZIS_B3D_EXPORTER) writeFileSync(${JSON.stringify(file)}, 'Другая запись')
        return handle
      }
      syncBuiltinESMExports()
    `
    return run([folder, output], {preload: ['--import', 'data:text/javascript,' + encodeURIComponent(setup)]})
  }
  assert.match(compete(output), /существует|занят/iu)
  assert.equal(readFileSync(output, 'utf8'), 'Другая запись')
  rmSync(output)
  assert.match(compete(join(folder, 'scene.json')), /измен|редакц/iu)
  assert.deepEqual(readdirSync(root).sort(), ['Закрытый проект', 'замеры.json'])
})

test('подмена временного содержимого перед публикацией блокирует выдачу B3D', native, t => {
  const {root, folder, output} = workspace(t)
  const setup = `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    const open = fs.open
    fs.open = async (...args) => {
      const handle = await open(...args)
      if (String(args[0]).endsWith('.tmp')) {
        const sync = handle.sync.bind(handle)
        handle.sync = async () => {
          await sync()
          await fs.writeFile(args[0], Buffer.alloc(Number((await handle.stat()).size)))
        }
      }
      return handle
    }
    syncBuiltinESMExports()
  `
  assert.match(run([folder, output], {preload: ['--import', 'data:text/javascript,' + encodeURIComponent(setup)]}), /измен|запис/iu)
  assert.deepEqual(readdirSync(root).sort(), ['Закрытый проект', 'замеры.json'])
})
