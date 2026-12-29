import { FileError, checkInputs, decodeJson, destination, exporterPath, publish, readBytes, readRevision } from './revision-files.mjs'
import { parseAssemblyInput } from '../../apps/api/src/web/approval3d-assembly-input.ts'
import { WebError } from '../../apps/api/src/web/types.ts'

const cli = 'node --import tsx scripts/approval3d/assembly.mjs '
const help = {
  preview: cli + 'preview <v001> <reference.b3d> <plan.json> [requirements.json]',
  build: cli + 'build <v001> <reference.b3d> <confirmation.json> <полный-путь-к-ПРОВЕРКА-модель.b3d> [requirements.json]',
  steps: [
    'Подтвердите width, height, depth с выступами и carcassThicknessMm в мм в requirements.json. По умолчанию файл берётся из папки редакции.',
    'Для первого preview задайте version 1 и referenceSha256 выбранного образца.',
    'Из отчёта перенесите sketchSha256 и выберите sample с ownerUid, faceUid и edgeUid из samples.',
    'Из pairs выберите targets с cabinetId, faceId и edgeId. В offsets задайте startMm от задней границы и при необходимости endMm от передней.',
    'Только если у установки acceptsEnvelope равно true, задайте в envelope охватывающий диаметр diameterMm, выступ наружу projectionMm и глубину внутрь insertionMm в мм. Оба расстояния измеряйте от наружной пласти. Для посадки заподлицо явно укажите нулевой выступ.',
    'Подтвердите эти три размера для выбранных стыков полем envelope.confirmed со значением true. При отсутствии замеров остановитесь. Объёмная модель в файле отсутствует.',
    'Повторите preview. Сверьте все позиции, стыки, материалы и ограничения. Только при status review перенесите planSha256.',
    'После переноса папки редакции или изменения metadata.json повторите просмотр и подтверждение.',
    'Для build подтвердите план полем confirmed и применимость крепежа к обеим плитам полем materialConfirmed. Для обоих полей требуется true.',
    'Нужен новый файл вне папок редакций. Выпуск в цех заблокирован. Порядок работы приведён в scripts/approval3d/ASSEMBLY.md.',
  ],
}

// Учитываем эквивалентную запись с экспонентой и конечными нулями.
// Незаметное округление даже одного замера меняет исходное задание.
function decimal(text) {
  const [mantissa, exponent = '0'] = text.toLowerCase().split('e')
  const [whole, fraction = ''] = mantissa.replace(/^-/, '').split('.')
  const digits = (whole + fraction).replace(/^0+/, '')
  return digits ? digits.replace(/0+$/, '') + 'e' + (digits.length - fraction.length + Number(exponent)) : '0'
}

function parseRevision(text) {
  // Число разделителей полей вне строк должно совпасть с числом
  // прочитанных ключей. Так видны и повторы с разным экранированием.
  let quoted = false, fields = 0
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++
    else if (text[i] === '"') quoted = !quoted
    else if (!quoted && text[i] === ':') fields++
  }
  const result = JSON.parse(text, (_key, value, context) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) fields -= Object.keys(value).length
    if (typeof value === 'number' && (!Number.isFinite(value) || context.source.length > 64 ||
      decimal(context.source) !== decimal(String(value)))) throw new Error()
    return value
  })
  if (fields) throw new Error()
  return result
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') return help
  const [mode, revision, referencePath, jobPath] = args
  const build = mode === 'build'
  const required = build ? 5 : 4
  if ((!build && mode !== 'preview') || args.length < required || args.length > required + 1)
    throw new FileError('Выберите preview или build. Для справки укажите --help.')
  const target = build ? await destination(args[4], true) : undefined
  if (!/\.b3d$/iu.test(referencePath) || !/\.json$/iu.test(jobPath))
    throw new FileError('Укажите образец B3D и файл задания JSON.')
  const inputs = new Map()
  const job = await readBytes(jobPath, 256 * 1024, inputs, 'Проверьте размер задания. Предел 256 КиБ.')
  const request = parseAssemblyInput(decodeJson(job), mode)
  if (request.revisionId || request.decisionId)
    throw new FileError('Локальная команда не проверяет идентификаторы редакции и решения с сайта.')
  const reference = await readBytes(referencePath, 32 * 1024 * 1024, inputs, 'Проверьте размер образца B3D. Предел 32 МиБ.')
  const input = await readRevision(revision, args[required], inputs, {parse: parseRevision, assembly: true})
  const {previewApprovalAssembly, exportApprovalAssembly} = await import('../../apps/api/src/web/approval3d-assembly.ts')
  const {b3dExport} = await import('../../apps/api/src/web/export.ts')
  const exportB3d = b3dExport(await exporterPath())
  if (!build) {
    const report = await previewApprovalAssembly(input, reference, request, exportB3d)
    await checkInputs(inputs)
    return report
  }
  const {bytes, report} = await exportApprovalAssembly(input, reference, request, exportB3d)
  await publish(target, bytes, inputs)
  return report
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))))
} catch (error) {
  const message = error instanceof FileError || error instanceof WebError ? error.message :
    error.code === 'EEXIST' ? 'Файл уже существует. Выберите новое имя копии.' :
    'Не удалось проверить сборку. Проверьте входные файлы и доступ к папке.'
  console.error(JSON.stringify({error: message}))
  process.exitCode = 1
}
