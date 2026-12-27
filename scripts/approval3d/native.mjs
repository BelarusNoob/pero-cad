import { createHash } from 'node:crypto'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compareApprovalB3d, inspectApprovalB3d } from '../../packages/web-model/src/approval-b3d.ts'
import { prepareNative, verifyNative } from './native-capture.mjs'

const sha = data => createHash('sha256').update(data).digest('hex')
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu
const modelLimit = 250 * 1024 * 1024
const limits = { releaseAllowed: false, physicalDrillingVerified: false, connectionsVerified: false }
const incomplete = message => ({ ...limits, status: 'incomplete', message })

// Отказываемся от UNC, имён устройств, потоков и переходов через ссылки в любом компоненте пути.
async function local(path, creating = false) {
  if (!path || /^[\\/]{2}|[\x00-\x1f]/u.test(path) || (creating && !isAbsolute(path))) throw new Error()
  const drive = process.platform === 'win32' && /^[a-z]:[\\/]/iu.test(path)
  if ((drive ? path.slice(2) : path).includes(':') || (creating && process.platform === 'win32' && !drive)) throw new Error()
  const full = resolve(path)
  const { root } = parse(full)
  const parts = full.slice(root.length).split(sep)
  if (/^[\\/]{2}/u.test(full) || (process.platform === 'win32' && !/^[a-z]:\\$/iu.test(root)) ||
    parts.some(p => !p || /[:\\]|[. ]$|^(?:con|nul|aux|prn|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(p))) throw new Error()
  let current = root
  if (creating) parts.pop()
  for (const part of parts) {
    current = join(current, part)
    if ((await lstat(current)).isSymbolicLink()) throw new Error()
  }
  return full
}

async function bytes(path, extension, max) {
  if (!path.toLowerCase().endsWith(extension)) throw new Error()
  const full = await local(path)
  if (!(await lstat(full)).isFile()) throw new Error()
  const file = await open(full, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size || stat.size > max) throw new Error()
    const buffer = Buffer.allocUnsafe(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const { bytesRead } = await file.read(buffer, offset, stat.size - offset)
      if (!bytesRead) throw new Error()
      offset += bytesRead
    }
    const end = await file.stat()
    if (stat.size !== end.size || stat.mtimeMs !== end.mtimeMs) throw new Error()
    return buffer
  } finally {
    await file.close()
  }
}

function only(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k))
}

async function job(path) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await bytes(path, '.json', 64 * 1024))
  // Проверяем исходную запись чисел, иначе дробный UID может округлиться до целого.
  const value = JSON.parse(text, (_key, item, context) => {
    if (typeof item === 'number' && !/^[1-9]\d*$/u.test(context.source)) throw new Error()
    return item
  })
  if (!only(value, ['version', 'confirmed', 'referenceSha256', 'revisionId', 'decisionId', 'material']) ||
    value.version !== 1 || value.confirmed !== true || !digest(value.referenceSha256)) throw new Error()
  const { revisionId, decisionId, material } = value
  if (revisionId !== undefined && !(typeof revisionId === 'string' && uuid.test(revisionId))) throw new Error()
  if (decisionId !== undefined && (!revisionId || typeof decisionId !== 'string' || !uuid.test(decisionId))) throw new Error()
  if (material !== undefined && (!only(material, ['uid', 'expected']) || !Number.isSafeInteger(material.uid) ||
    material.uid < 1 || typeof material.expected !== 'string' || !material.expected.trim() ||
    !material.expected.isWellFormed() || material.expected.includes('\0'))) throw new Error()
  // JSON.parse сохраняет последнюю запись. В задании разрешены только два уровня полей без повторов.
  const keys = text.match(/"(?:\\.|[^"\\])*"\s*:?/gu).filter(s => s.endsWith(':'))
  if (keys.length !== Object.keys(value).length + (material ? 2 : 0)) throw new Error()
  return value
}

const fields = {
  objects: 'объектов', panels: 'панелей', butts: 'кромок', cuts: 'выборок',
  holes: 'определений отверстий', holeOwners: 'владельцев отверстий',
}

function crossCheck(file, native) {
  for (const [side, title] of [['before', 'эталона'], ['after', 'новой модели']]) {
    for (const [key, name] of Object.entries(fields)) {
      const count = file[side]?.[key]
      if (!Number.isSafeInteger(count) || count < 0 || count !== native[side]?.[key]) {
        return 'Не подтверждено одинаковое количество ' + name + ' в файле и снимке ' + title + '.'
      }
    }
    const identity = file.identity?.[side]
    if (!digest(identity) || identity !== native.identity?.[side]) {
      return 'Файл и снимок ' + title + ' не удалось согласовать. Проверьте UID и вложенность объектов, ' +
        'материал и толщину панелей, принадлежность операций и параметры отверстий.'
    }
  }
}

function publicSummary(summary) {
  return Object.fromEntries(Object.entries(summary ?? {}).filter(([key, value]) =>
    Number.isSafeInteger(value) || typeof value === 'boolean' ||
    (key === 'profile' && typeof value === 'string' && /^\d+\.\d+$/u.test(value))))
}

function publicCheck({ before, after, identity, ...check }) {
  return { before: publicSummary(before), after: publicSummary(after), ...check }
}

export function compareChecks(file, native) {
  const result = { ...limits, file: publicCheck(file), native: native && publicCheck(native) }
  const reasons = []
  let different = false
  for (const [check, where] of [[file, 'в файлах B3D'], [native, 'на снимках БАЗИСа']]) {
    if (!check) {
      reasons.push('Нужны манифест с верным SHA-256 и полные протоколы повторного открытия обеих копий в БАЗИСе.')
      continue
    }
    if (Number.isSafeInteger(check.differences) && check.differences > 0) {
      different = true
      reasons.push('Обнаружены расхождения ' + where + '.')
      if (check.findings.some(f => f.code === 'B3D_MATERIAL' || f.code === 'native_material')) {
        reasons.push('Не подтверждена требуемая замена материала указанной панели.')
      }
    }
    if (check.issues !== 0 || !Number.isSafeInteger(check.differences) || check.differences < 0) {
      reasons.push('Не все обязательные поля доступны ' + where + '.')
    }
  }
  const mismatch = native && crossCheck(file, native)
  if (mismatch) reasons.push(mismatch)
  if (reasons.length) return { ...result, status: different ? 'different' : 'incomplete', message: reasons.join(' ') }
  return { ...result, status: 'matched', message: 'Проверенные поля совпали с учётом задания. ' +
    'Определения отверстий видны. Физическая присадка панелей и полный набор монтажных связей не подтверждены.' }
}

export async function execute(command, ...args) {
  let message = 'Проверьте команду и количество аргументов.'
  try {
    if (command === 'inspect' && args.length === 1) {
      message = 'Проверьте локальный путь, размер и формат B3D.'
      const model = await bytes(args[0], '.b3d', modelLimit)
      const summary = publicSummary(inspectApprovalB3d(model))
      return { ...limits, status: 'inspected', sha256: sha(model), summary,
        message: 'Прочитан паспорт файла. Повторное открытие в БАЗИСе не проверялось.' }
    }
    if (!(command === 'prepare' && args.length === 4 || command === 'compare' && [3, 5].includes(args.length))) {
      return incomplete(message)
    }
    const [jobPath, referencePath, candidatePath, folder, manifestSha256] = args
    message = 'Проверьте локальное задание, подтверждение эталона, идентификаторы редакции и решения, параметры замены.'
    const { revisionId, decisionId, material, referenceSha256 } = await job(jobPath)
    message = 'Проверьте локальный путь, размер и формат эталона B3D.'
    const reference = await bytes(referencePath, '.b3d', modelLimit)
    if (sha(reference) !== referenceSha256) return incomplete('SHA-256 файла не совпадает с подтверждённым эталоном.')
    message = 'Проверьте локальный путь и размер новой модели B3D.'
    const candidate = await bytes(candidatePath, '.b3d', modelLimit)
    const binding = { revisionId, decisionId, referenceSha256, candidateSha256: sha(candidate) }
    const options = { reference, candidate, revisionId, decisionId, material }
    message = 'Не удалось прочитать оба файла B3D. Проверьте формат и целостность моделей.'
    const file = compareApprovalB3d(options)
    if (command === 'prepare') {
      message = 'Укажите абсолютный путь к новой папке на локальном диске.'
      const directory = await local(folder, true)
      const prepared = await prepareNative({ ...options, directory })
      return { ...limits, ...binding, ...prepared, status: 'prepared',
        message: 'Созданы две копии и задания. Сохраните SHA-256 манифеста отдельно до открытия моделей.' }
    }
    let native
    if (folder && digest(manifestSha256)) {
      try {
        native = await verifyNative({ ...options, directory: await local(folder), manifestSha256 })
      } catch {
        // При недостоверном пакете сохраняем результат отдельной сверки B3D.
      }
    }
    return { ...binding, ...compareChecks(file, native) }
  } catch {
    return incomplete(message)
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await execute(...process.argv.slice(2))
  console.log(JSON.stringify(report))
  process.exitCode = report.status === 'different' ? 1 : report.status === 'incomplete' ? 2 : 0
}
