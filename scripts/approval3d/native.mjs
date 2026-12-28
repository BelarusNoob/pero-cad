import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, open, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compareApprovalB3d, inspectApprovalB3d, measureApprovalGeometry } from '../../packages/web-model/src/approval-b3d.ts'
import { prepareNative, verifyNative, verifyNativeAxes } from './native-capture.mjs'

const sha = data => createHash('sha256').update(data).digest('hex')
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu
const modelLimit = 250 * 1024 * 1024
const limits = { releaseAllowed: false, physicalDrillingVerified: false, connectionsVerified: false }
const incomplete = message => ({ ...limits, status: 'incomplete', message })
const axes = { width: 'ширина', depth: 'глубина', height: 'высота' }
const toleranceMm = 0.001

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

function validDimensions(value) {
  const keys = Object.keys(axes)
  return only(value, keys) && keys.every(key => Number.isFinite(value[key]) && value[key] > 0)
}

async function job(path) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await bytes(path, '.json', 64 * 1024))
  // Проверяем исходную запись чисел, иначе дробный UID может округлиться до целого.
  const value = JSON.parse(text, (key, item, context) => {
    if ((key === 'uid' || key === 'version') && !/^[1-9]\d*$/u.test(context.source)) throw new Error()
    return item
  })
  if (!only(value, ['version', 'confirmed', 'referenceSha256', 'revisionId', 'decisionId', 'material', 'dimensions']) ||
    value.version !== 1 || value.confirmed !== true || !digest(value.referenceSha256)) throw new Error()
  const { revisionId, decisionId, material, dimensions } = value
  if (dimensions !== undefined && !validDimensions(dimensions)) throw new Error()
  if (revisionId !== undefined && !(typeof revisionId === 'string' && uuid.test(revisionId))) throw new Error()
  if (decisionId !== undefined && (!revisionId || typeof decisionId !== 'string' || !uuid.test(decisionId))) throw new Error()
  if (material !== undefined && (!only(material, ['uid', 'expected']) || !Number.isSafeInteger(material.uid) ||
    material.uid < 1 || typeof material.expected !== 'string' || !material.expected.trim() ||
    !material.expected.isWellFormed() || material.expected.includes('\0'))) throw new Error()
  // JSON.parse сохраняет последнюю запись. В задании разрешены только два уровня полей без повторов.
  const keys = text.match(/"(?:\\.|[^"\\])*"\s*:?/gu).filter(s => s.endsWith(':'))
  if (keys.length !== Object.keys(value).length + (material ? 2 : 0) + (dimensions ? 3 : 0)) throw new Error()
  return value
}

// Измеряем исходные байты заново, независимо от протоколов повторного открытия.
function measureModels(expected, reference, candidate) {
  const a = measureApprovalGeometry(reference)
  const b = measureApprovalGeometry(candidate)
  return { expected, reference: a.physical, candidate: b.physical, referencePanels: a.panels, candidatePanels: b.panels }
}

function checkDimensions(sizes) {
  if (!sizes) return { message: 'В задании нет размеров. Габариты по заданию не проверены.' }
  const { expected } = sizes
  const dimensions = { expected, toleranceMm, status: 'matched' }
  const reasons = []
  for (const [side, title] of [['reference', 'Эталон'], ['candidate', 'Копия']]) {
    const actual = sizes[side]
    if (!validDimensions(actual)) {
      if (dimensions.status === 'matched') dimensions.status = 'incomplete'
      reasons.push(title + '. Не удалось проверить габариты. Геометрия B3D неполна или не поддерживается.')
      const panels = sizes[side + 'Panels']
      if (panels) {
        dimensions[side + 'Panels'] = panels
        reasons.push(`Справочно учтены контуры ${panels.measured} из ${panels.total} панелей до обработки, без фурнитуры.`)
      }
      continue
    }
    dimensions[side] = actual
    for (const [axis, label] of Object.entries(axes)) {
      // Границы включены. Разность 20,001 и 20 в Number чуть больше 0,001.
      if (actual[axis] < expected[axis] - toleranceMm || actual[axis] > expected[axis] + toleranceMm) {
        dimensions.status = 'different'
        reasons.push(`${title}, ${label} ${actual[axis]} мм, задано ${expected[axis]} мм.`)
      }
    }
  }
  return { dimensions, message: reasons.join(' ') || 'Габариты обеих моделей соответствуют заданию.' }
}

const fields = {
  objects: 'объектов', panels: 'панелей', butts: 'кромок', cuts: 'выборок',
  holes: 'определений отверстий', holeOwners: 'владельцев отверстий',
}

function crossCheck(file, native, selected) {
  for (const [side, title] of [['before', 'эталона'], ['after', 'новой модели']]) {
    if (selected && side !== selected) continue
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

export function compareChecks(file, native, sizes) {
  const { message, ...geometry } = checkDimensions(sizes)
  const result = { ...limits, ...geometry, file: publicCheck(file), native: native && publicCheck(native) }
  const reasons = []
  let different = geometry.dimensions?.status === 'different'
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
  if (reasons.length || (geometry.dimensions && geometry.dimensions.status !== 'matched')) {
    return { ...result, status: different ? 'different' : 'incomplete', message: [message, ...reasons].join(' ') }
  }
  return { ...result, status: 'matched', message: 'Проверенные поля совпали с учётом задания. ' +
    'Определения отверстий видны. Физическая присадка панелей и полный набор монтажных связей не подтверждены. ' + message }
}

// Публикуем только целый файл. link не заменит занятое имя, даже если его
// успели создать во время записи. Временный файл находится на том же диске.
async function saveAxesHtml(path, report) {
  if (!path.toLowerCase().endsWith('.html')) throw new Error()
  const target = await local(path, true)
  const { makeAxesHtml } = await import('./axes-viewer.mjs')
  const html = await makeAxesHtml(report)
  const temp = join(dirname(target), randomUUID() + '.tmp')
  const file = await open(temp, 'wx', 0o600)
  try {
    try { await file.writeFile(html) }
    finally { await file.close() }
    await link(temp, target)
  } finally {
    await unlink(temp)
  }
}

async function axesReport(model, output) {
  const sha256 = sha(model)
  let projection
  try {
    const { projectApprovalAxes } = await import('../../packages/web-model/src/approval-b3d-axes.ts')
    projection = projectApprovalAxes(model)
  } catch (error) {
    const reason = error.message?.startsWith('Превышен предел')
      ? 'Превышен предел расчёта карты осей.'
      : 'Не удалось рассчитать карту осей. Проверьте формат и структуру B3D.'
    return { ...incomplete(reason), sha256 }
  }
  const complete = projection.coverage === 'complete'
  const note = complete ? 'Рассчитаны пересечения осей с панелями до обработки.'
    : 'Расчёт неполный. Проверьте охват и предупреждения.'
  const report = { ...limits, sha256, projection, status: complete ? 'projected' : 'incomplete',
    message: note + ' Физическая присадка и монтажные связи не подтверждены.' }
  return publishAxes(report, output)
}

async function nativeAxesReport(options, file, sizes, side, output) {
  const stage = side === 'reference' ? 'before' : 'after'
  const records = await verifyNativeAxes(options)
  const native = records.comparison
  // В каждом снимке inspect отмечает неверный тип значения IsFastener
  // одной проблемой на весь снимок. Список findings ограничен и может быть усечён.
  const flagIssues = [native.before, native.after].filter(summary => summary.invalidFastenerFlags > 0).length
  if (native.issues !== flagIssues) return incomplete('Обязательные сведения в снимках БАЗИСа неполны или противоречивы.')
  try {
    const { assertNativeFramesRightHanded } = await import('../../packages/web-model/src/approval-b3d-axes-native.ts')
    assertNativeFramesRightHanded(stage === 'before' ? records.after : records.before)
  } catch {
    return incomplete('Не подтверждена правая система координат в снимке второй копии БАЗИСа.')
  }
  const mismatch = crossCheck(file, native, stage)
  if (mismatch) return incomplete(mismatch)
  const comparison = compareChecks(file, native, sizes).status
  const model = options[side]
  let projection
  try {
    const { projectNativeApprovalAxes } = await import('../../packages/web-model/src/approval-b3d-axes.ts')
    const result = projectNativeApprovalAxes(model, records[stage], native.identity[stage])
    const nativeSource = { side, original: result.original, confirmedGroups: result.confirmedGroups, comparison }
    projection = { ...result.projection, nativeSource }
    if (Buffer.byteLength(JSON.stringify(projection)) > 8 * 1024 * 1024) {
      return incomplete('Превышен предел размера карты осей.')
    }
  } catch (error) {
    return incomplete(error.message?.startsWith('Превышен предел')
      ? 'Превышен предел расчёта карты осей.'
      : 'Не удалось подтвердить состав, положения, контуры и оси выбранного файла по его снимку БАЗИСа.')
  }
  const pair = { matched: 'Проверенные поля пары совпали с учётом задания.',
    incomplete: 'Сверка пары неполна.', different: 'В ходе сверки пары обнаружены расхождения.' }
  const message = [side === 'reference' ? 'Карта эталона.' : 'Карта новой модели.',
    'Число положений групп, дополненных по снимку БАЗИСа, равно ' + projection.nativeSource.confirmedGroups + '.',
    pair[comparison], !sizes && 'Габариты по заданию не проверены.',
    flagIssues && 'Признак фурнитуры недостоверен.',
    'Расчёт неполный. Физическая присадка и монтажные связи не подтверждены.'].filter(Boolean).join(' ')
  return publishAxes({ ...incomplete(message), sha256: sha(model), projection }, output)
}

async function publishAxes(report, output) {
  const { projection } = report
  const failure = reason => projection.nativeSource ? incomplete(reason) : { ...report, ...incomplete(reason) }
  if (!projection.axes.length && !projection.panels.length && (projection.nativeSource || output !== undefined)) {
    return failure('Нет данных для карты. HTML не создан.')
  }
  if (output === undefined) return report
  try {
    await saveAxesHtml(output, report)
    return { ...report, message: report.message + ' Карта HTML сохранена.' }
  } catch (error) {
    const reason = error.message?.startsWith('Превышен предел')
      ? 'Превышен предел размера карты HTML.'
      : 'Не удалось записать HTML. Укажите абсолютный путь к новому файлу .html в существующей локальной папке. ' +
        'Диск должен поддерживать жёсткие ссылки.'
    return failure(reason)
  }
}

async function jointsReport(args) {
  const failure = message => ({
    ...incomplete(message + ' Пригодность выбранного крепежа для материала не подтверждена.'),
    materialCompatibilityVerified: false, checked: 0, expected: 0, placements: [], uncheckedContacts: [],
  })
  if (args.length !== 3) return failure('Укажите задание стыков, эталон и проверяемую модель B3D.')
  const [jobPath, referencePath, candidatePath] = args
  let message = 'Проверьте путь, размер, кодировку и поля задания стыков.'
  try {
    const { parseJointJob } = await import('../../packages/web-model/src/approval-b3d-joint-job.ts')
    const input = await bytes(jobPath, '.json', 256 * 1024)
    const spec = parseJointJob(new TextDecoder('utf-8', { fatal: true }).decode(input))
    message = 'Проверьте локальный путь и размер эталона B3D.'
    const reference = await bytes(referencePath, '.b3d', modelLimit)
    message = 'Проверьте локальный путь и размер проверяемой модели B3D.'
    const candidate = await bytes(candidatePath, '.b3d', modelLimit)
    message = 'Не удалось выполнить проверку стыков.'
    const { compareApprovalJoints } = await import('../../packages/web-model/src/approval-b3d-joints.ts')
    return compareApprovalJoints(reference, candidate, spec)
  } catch {
    return failure(message)
  }
}

export async function execute(command, ...args) {
  if (command === 'joints') return jointsReport(args)
  let message = 'Проверьте команду и количество аргументов.'
  try {
    if (command === 'axes' && [1, 2].includes(args.length)) {
      message = 'Проверьте локальный путь и размер B3D.'
      return await axesReport(await bytes(args[0], '.b3d', modelLimit), args[1])
    }
    if (command === 'inspect' && args.length === 1) {
      message = 'Проверьте локальный путь, размер и формат B3D.'
      const model = await bytes(args[0], '.b3d', modelLimit)
      const summary = publicSummary(inspectApprovalB3d(model))
      const { physical: measuredDimensions, panels: panelDimensions } = measureApprovalGeometry(model)
      const note = measuredDimensions ? 'Измерены габариты.' : 'Габариты по геометрии файла не подтверждены.'
      const info = panelDimensions ? ' Справочно указаны размеры по контурам панелей до обработки.' : ''
      return { ...limits, status: 'inspected', sha256: sha(model), summary, measuredDimensions, panelDimensions,
        message: 'Прочитан паспорт файла. ' + note + info + ' Повторное открытие в БАЗИСе не проверялось.' }
    }
    const [jobPath, referencePath, candidatePath, folder, manifestSha256, side, output] = args
    if (command === 'axes-native') {
      if (![6, 7].includes(args.length) || !['reference', 'candidate'].includes(side) || !folder || !digest(manifestSha256)) {
        return incomplete('Укажите задание, оба B3D, папку пакета, SHA-256 манифеста и сторону reference или candidate.')
      }
    } else if (!(command === 'prepare' && args.length === 4 || command === 'compare' && [3, 5].includes(args.length))) {
      return incomplete(message)
    }
    message = 'Проверьте подтверждение эталона, размеры, идентификаторы редакции и решения, параметры замены в задании.'
    const { revisionId, decisionId, material, referenceSha256, dimensions: expected } = await job(jobPath)
    message = 'Проверьте локальный путь, размер и формат эталона B3D.'
    const reference = await bytes(referencePath, '.b3d', modelLimit)
    if (sha(reference) !== referenceSha256) return incomplete('SHA-256 файла не совпадает с подтверждённым эталоном.')
    message = 'Проверьте локальный путь и размер новой модели B3D.'
    const candidate = await bytes(candidatePath, '.b3d', modelLimit)
    const binding = { revisionId, decisionId, referenceSha256, candidateSha256: sha(candidate) }
    const options = { reference, candidate, revisionId, decisionId, material }
    message = 'Не удалось прочитать оба файла B3D. Проверьте формат и целостность моделей.'
    const file = compareApprovalB3d(options)
    const sizes = expected && measureModels(expected, reference, candidate)
    if (command === 'prepare') {
      const result = { ...limits, ...binding, ...checkDimensions(sizes) }
      if (result.dimensions?.status === 'different') return { ...result, file: publicCheck(file), status: 'different' }
      try {
        const directory = await local(folder, true)
        const prepared = await prepareNative({ ...options, directory })
        return { ...result, ...prepared, status: 'prepared',
          message: result.message + ' Созданы две копии и задания. Сохраните SHA-256 манифеста отдельно до открытия моделей.' }
      } catch {
        return { ...result, status: 'incomplete',
          message: result.message + ' Не удалось создать пакет. Укажите абсолютный путь к новой папке на локальном диске.' }
      }
    }
    if (command === 'axes-native') {
      message = 'Проверьте папку пакета, SHA-256 манифеста, привязку задания и протоколы открытия обеих копий.'
      return await nativeAxesReport({ ...options, directory: await local(folder), manifestSha256 }, file, sizes, side, output)
    }
    let native
    if (folder && digest(manifestSha256)) {
      try {
        native = await verifyNative({ ...options, directory: await local(folder), manifestSha256 })
      } catch {
        // При недостоверном пакете сохраняем результат отдельной сверки B3D.
      }
    }
    return { ...binding, ...compareChecks(file, native, sizes) }
  } catch {
    return incomplete(message)
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await execute(...process.argv.slice(2))
  console.log(JSON.stringify(report))
  process.exitCode = report.status === 'different' ? 1 : report.status === 'incomplete' ? 2 : 0
}
