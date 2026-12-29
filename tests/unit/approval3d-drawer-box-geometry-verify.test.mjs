import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { jsonHash } from '../../scripts/approval3d/cli-files.mjs'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const drawerBox = {bottom: 'insetRear', wallMm: 15, bottomMm: 10, gapMm: 9, depthMm: 420, travelMm: 350, riseMm: 8}
const recipe = {kind: 'case', name: 'Тумба', size: [720, 612, 522], drawerBox,
  bands: [{columns: [{type: 'drawers', count: 2}]}]}
const read = file => JSON.parse(readFileSync(file, 'utf8'))
function write(file, value) {
  writeFileSync(file, JSON.stringify(value))
  return file
}

function run(script, code, ...args) {
  const {status, stdout, stderr} = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/' + script + '.mjs', ...args],
    {cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000})
  assert.equal(status, code, stderr || stdout)
  return JSON.parse(stdout || stderr)
}

test('verify сверяет запрос со всеми коробами по сохранённому рецепту и после пересчёта ширины', t => {
  const root = mkdtempSync(join(tmpdir(), 'pero-drawers-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const task = values => write(join(root, 'requirements.json'), values)
  const base = run('cli', 0, 'recipe', write(join(root, 'recipe.json'), recipe), join(root, 'Проект')).directory
  const file = join(base, 'spec.json')
  assert.equal(run('verify', 0, file, task({drawerBox})).ok, true)
  const altered = {...drawerBox, gapMm: drawerBox.gapMm + 1}
  assert.match(run('verify', 1, file, task({drawerBox: altered})).error, /короб|ящик/iu)
  assert.match(run('verify', 1, write(join(root, 'spec.json'), read(file)), task({drawerBox})).error, /короб|ящик/iu)
  const change = task({width: 860})
  const resized = run('cli', 0, 'resize', base, change).directory
  const verify = code => run('verify', code, join(resized, 'spec.json'), change,
    '--resize-from', file, '--recipe', join(base, 'recipe.json'))
  assert.equal(verify(0).ok, true)
  const next = read(join(resized, 'recipe.json'))
  assert.deepEqual(next.drawerBox, drawerBox)
  // Даже если обновлён отпечаток, новую схему нельзя выдать за прежнюю.
  delete next.drawerBox
  write(join(resized, 'recipe.json'), next)
  const metadata = join(resized, 'metadata.json')
  write(metadata, {...read(metadata), recipeSha256: jsonHash(next)})
  assert.match(verify(1).error, /короб|ящик/iu)
})
