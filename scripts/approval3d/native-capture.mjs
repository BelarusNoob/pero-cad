import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { checkJournal } from './native-journal.mjs'
import { compareSnapshots } from './native-probe.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const stages = ['a', 'b']
const requireValid = value => { if (!value) throw new Error('Недостоверный пакет проверки БАЗИС.') }
const decoder = new TextDecoder('utf-8', { fatal: true })
const normalized = path => process.platform === 'win32' ? path.toLowerCase() : path

async function local(directory, creating) {
  requireValid(isAbsolute(directory) && directory === resolve(directory) && !/^[\\/]{2}|[\x00-\x1f]/u.test(directory))
  const base = creating ? dirname(directory) : directory
  requireValid(normalized(await realpath(base)) === normalized(base))
}

async function bytes(path, limit) {
  const stat = await lstat(path)
  requireValid(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit)
  const data = await readFile(path)
  requireValid(data.length === stat.size)
  return data
}

// Противоречие даже во вложенной записи нельзя скрыть одинаковыми копиями в журнале и снимке.
const requiredTrue = new Set(['ok', 'consistent_snapshot', 'tree_complete', 'uid_complete'])
const requiredFalse = new Set(['partial', 'truncated', 'isError', 'model_changed'])

// JSON.parse сворачивает повторы, включая эквивалентные ключи с экранированием.
// В правильном JSON число двоеточий вне строк равно числу полей всех объектов.
function parseAxesJson(text) {
  requireValid(typeof text === 'string')
  let fields = 0, quoted = false
  const parsed = JSON.parse(text, (key, value, context) => {
    if (requiredTrue.has(key)) requireValid(value === true)
    if (requiredFalse.has(key)) requireValid(value === false)
    if (key === 'error') requireValid(value === null)
    if (key === 'errors') requireValid(Array.isArray(value) && value.length === 0)
    if (value && typeof value === 'object' && !Array.isArray(value)) fields += Object.keys(value).length
    if (typeof value === 'number') {
      requireValid(Number.isFinite(value))
      // Даже дробный UID может округлиться до целого при разборе JSON.
      if (/^(?:(?:parent|native_parent|panel|owner)_)?uid$/u.test(key)) requireValid(/^[1-9]\d*$/u.test(context.source))
    }
    return value
  })
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++
    else if (text[i] === '"') quoted = !quoted
    else if (!quoted && text[i] === ':') fields--
  }
  requireValid(fields === 0)
  return parsed
}

// Проверка повторно строит задания. Из входного манифеста не берутся пути либо исполняемый код.
async function plan(input, id, created) {
  requireValid(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id))
  requireValid(Number.isSafeInteger(created) && created > 0 && created <= Date.now())
  const { directory, reference, candidate, revisionId, material } = input
  const job = { revisionId: revisionId ?? null, material: material ? { uid: material.uid, expected: material.expected } : null,
    reference: sha(reference), candidate: sha(candidate) }
  // Не меняем сериализацию прежних пакетов без привязки к решению.
  if (input.decisionId !== undefined) {
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu
    requireValid([revisionId, input.decisionId].every(value => typeof value === 'string' && uuid.test(value)))
    job.decisionId = input.decisionId
  }
  const jobSha256 = sha(JSON.stringify(job))
  const template = (await readFile(new URL('./native-probe.js.in', import.meta.url), 'utf8')).replaceAll('\r\n', '\n')
  const manifest = { version: 1, id, created, jobSha256, stages: {} }
  const files = new Map()
  for (const stage of stages) {
    const data = stage === 'a' ? reference : candidate
    const capture = { id, stage, jobSha256, sha256: sha(data) }
    const model = join(directory, stage + '-' + id + '.b3d').replaceAll('\\', '/')
    const result = join(directory, stage + '.json').replaceAll('\\', '/')
    const config = JSON.stringify([model, result, capture]).replace(/[^\x00-\x7f]/g,
      c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
    const script = template.replace('__CONFIG__', () => config)
    const args = JSON.stringify({commands: [
      {action: 'load_model', params: { filepath: model }},
      {action: 'inspect_model', params: { max_depth: 64, max_objects: 10000 }},
    ]})
    files.set(model, data)
    files.set(join(directory, stage + '.js'), script)
    files.set(join(directory, stage + '.args.json'), args)
    manifest.stages[stage] = { capture, model, result, scriptSha256: sha(script), argsSha256: sha(args) }
  }
  return { manifest, files }
}

export async function prepareNative(input) {
  try {
    await local(input.directory, true)
    const {manifest, files} = await plan(input, randomUUID(), Date.now())
    const body = JSON.stringify(manifest)
    await mkdir(input.directory, {mode: 0o700})
    files.set(join(input.directory, 'manifest.json'), body)
    for (const [path, data] of files) await writeFile(path, data, {flag: 'wx', mode: 0o600})
    return { manifestSha256: sha(body) }
  } catch {
    throw new Error('Не удалось подготовить новый локальный пакет проверки БАЗИС.')
  }
}

// Внешний оператор проверяет пакет до первого открытия. Возвращаем восстановленный план.
export async function verifyPreparation(input) {
  return readPreparation(input, JSON.parse)
}

async function readPreparation(input, parse) {
  try {
    const { directory } = input
    await local(directory, false)
    const raw = await bytes(join(directory, 'manifest.json'), 64 * 1024)
    requireValid(sha(raw) === input.manifestSha256)
    const saved = parse(decoder.decode(raw))
    const {manifest, files} = await plan(input, saved.id, saved.created)
    requireValid(equal(saved, manifest))
    for (const [path, expected] of files) {
      const expectedBytes = Buffer.isBuffer(expected) ? expected : Buffer.from(expected)
      requireValid(expectedBytes.equals(await bytes(path, expectedBytes.length)))
    }
    return manifest
  } catch {
    throw new Error('Не подтверждены файлы подготовленного пакета БАЗИС.')
  }
}

export async function verifyNative(input) {
  return (await readNative(input, JSON.parse)).comparison
}

// Только локальному расчёту нужны сами снимки. Передаём проверенные объекты без повторного чтения.
export async function verifyNativeAxes(input) {
  return readNative(input, parseAxesJson)
}

async function readNative(input, parse) {
  try {
    const { directory } = input
    const manifest = await readPreparation(input, parse)
    const ids = new Set()
    const snapshots = []
    let since = manifest.created
    for (const stage of stages) {
      const load = async suffix => parse(decoder.decode(await bytes(join(directory, stage + suffix), 64 * 1024 * 1024)))
      const open = await load('.open.json')
      // checkJournal сверяет также JSON внутри текстового ответа моста.
      if (parse === parseAxesJson) parse(open.response.content[0].text)
      const journal = await load('.journal.json')
      const snapshot = await load('.json')
      checkJournal({ directory, stage, ids, since, expected: manifest.stages[stage], open, journal, snapshot })
      snapshots.push(snapshot)
      since = journal.started_at * 1000
    }
    const [before, after] = snapshots
    return { before, after, comparison: compareSnapshots(before, after, input.material) }
  } catch {
    throw new Error('Не подтверждены файл, открытие модели или полнота протокола БАЗИС.')
  }
}
