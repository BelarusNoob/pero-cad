import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { checkSavedControls, localPath, savedRecipePath } from './cli-files.mjs'

class SketchError extends Error {}
const invalidPath = 'Укажите локальный путь без ссылок и потоков.'
const changed = 'Во время выгрузки изменились файлы редакции или путь. Повторите проверку.'
const occupied = 'Файл уже существует. Выберите новое имя эскиза.'
const stat = file => lstat(file, {bigint: true})
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino
const sameInput = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

function pathSyntax(path, absolute = false) {
  const drive = process.platform === 'win32' && /^[a-z]:[\\/]/iu.test(path)
  if (!path || /^[\\/]{2}|[\x00-\x1f]/u.test(path) || (drive ? path.slice(2) : path).includes(':') ||
    (absolute && (!isAbsolute(path) || (process.platform === 'win32' && !drive)))) throw new SketchError(invalidPath)
}

async function local(path, directory = false) {
  pathSyntax(path)
  try { return await localPath(path, 'файлу', directory) }
  catch { throw new SketchError(invalidPath) }
}

async function readExactly(file, size) {
  const bytes = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const {bytesRead} = await file.read(bytes, offset, size - offset, offset)
    if (!bytesRead) throw new SketchError(changed)
    offset += bytesRead
  }
  return bytes
}

async function readJson(path, limit, inputs) {
  if (!/\.json$/iu.test(path)) throw new SketchError('Укажите файл требований в формате JSON.')
  const full = await local(path)
  const before = await stat(full)
  if (!before.isFile() || !before.size || before.size > BigInt(limit))
    throw new SketchError('Проверьте размер файлов редакции и требований.')
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!sameInput(before, await file.stat({bigint: true}))) throw new SketchError(changed)
    const bytes = await readExactly(file, Number(before.size))
    inputs.set(full, before)
    try { return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)) }
    catch { throw new SketchError('Проверьте JSON файлов редакции и требований.') }
  } finally { await file.close() }
}

async function destination(path) {
  pathSyntax(path, true)
  const name = basename(path)
  if (!/^ЭСКИЗ-(?!\s)[^\\/:*?"<>|]+\.b3d$/u.test(name) || /[\\/]$/u.test(path))
    throw new SketchError('Укажите имя нового файла вида ЭСКИЗ-модель.b3d.')
  const directory = await local(dirname(path), true)
  if (directory.split(sep).some(part => /^v\d{3,}$/iu.test(part)))
    throw new SketchError('Сохраните эскиз вне папок редакций.')
  if (await stat(path).catch(error => { if (error.code !== 'ENOENT') throw error }))
    throw new SketchError(occupied)
  return {directory, folder: await stat(directory), name}
}

// Жёсткая ссылка публикует целый проверенный файл только под свободным именем.
async function publish({directory, name, folder}, bytes, inputs) {
  const checkDirectory = async () => {
    if (!sameFile(folder, await stat(await local(directory, true)))) throw new SketchError(changed)
  }
  await checkDirectory()
  // В конце работы CLI привязываем относительные имена к уже проверенной папке.
  process.chdir(directory)
  if (!sameFile(folder, await stat('.'))) throw new SketchError(changed)
  const temp = randomUUID() + '.tmp'
  const file = await open(temp, 'wx+', 0o600)
  try {
    await file.writeFile(bytes)
    await file.sync()
    for (const [path, before] of inputs) {
      if (before === undefined) {
        // Если при чтении рецепта не было, его появление тоже меняет исходную редакцию.
        if (await stat(path).catch(error => { if (error.code !== 'ENOENT') throw error })) throw new SketchError(changed)
      } else if (!sameInput(before, await stat(await local(path)))) throw new SketchError(changed)
    }
    await checkDirectory()
    const before = await file.stat({bigint: true})
    if (before.size !== BigInt(bytes.length) || !(await readExactly(file, bytes.length)).equals(bytes) ||
      !sameInput(before, await stat(temp))) throw new SketchError(changed)
    await link(temp, name)
  } finally {
    try {
      if (sameFile(await file.stat({bigint: true}), await stat(temp))) await unlink(temp)
    } finally { await file.close() }
  }
}

async function main(args) {
  if (args.length < 2 || args.length > 3)
    throw new SketchError('Укажите папку v001, полный путь к новому ЭСКИЗ-модель.b3d и при необходимости requirements.json.')
  const [revision, output, measurements] = args
  const target = await destination(output)
  const directory = await local(revision, true)
  const version = basename(directory)
  const inputs = new Map()
  const metadata = await readJson(join(directory, 'metadata.json'), 1024 * 1024, inputs)
  if (!/^v(?:00[1-9]|0[1-9]\d|[1-9]\d{2,})$/u.test(version) || metadata?.version !== version ||
    !Array.isArray(metadata.sources) || typeof metadata.createdAt !== 'string' || !Number.isFinite(Date.parse(metadata.createdAt)))
    throw new SketchError('Проверьте номер редакции и metadata.json.')
  const spec = await readJson(join(directory, 'spec.json'), 2 * 1024 * 1024, inputs)
  const scene = await readJson(join(directory, 'scene.json'), 4 * 1024 * 1024, inputs)
  if (metadata.name !== scene?.name) throw new SketchError('Сцена и metadata.json относятся к разным редакциям.')
  const recipeFile = await savedRecipePath(directory, metadata).catch(() => {
    throw new SketchError('Сверьте файл рецепта и его отпечаток в metadata.json.')
  })
  const recipe = recipeFile ? await readJson(recipeFile, 2 * 1024 * 1024, inputs) : undefined
  if (!recipeFile) inputs.set(join(directory, 'recipe.json'), undefined)
  try { checkSavedControls(metadata, scene, recipe) }
  catch { throw new SketchError('Сверьте рецепт и контрольные размеры в файлах исходной редакции.') }
  const requirements = measurements === undefined ? undefined : await readJson(measurements, 64 * 1024, inputs)
  let executable = process.env.BAZIS_B3D_EXPORTER || 'pero-b3d-export'
  if (executable !== 'pero-b3d-export') {
    try {
      pathSyntax(executable, true)
      executable = await local(executable)
    } catch { throw new SketchError('Проверьте путь к локальному экспортёру B3D.') }
  }
  const {exportApprovalSketch} = await import('../../apps/api/src/web/approval3d-sketch.ts')
  const {b3dExport} = await import('../../apps/api/src/web/export.ts')
  const {WebError} = await import('../../apps/api/src/web/types.ts')
  const {bytes, report} = await exportApprovalSketch({spec, scene, recipe, requirements}, b3dExport(executable))
    .catch(error => {
      if (error instanceof WebError) throw new SketchError(error.message)
      throw new SketchError('Не удалось проверить эскиз. Проверьте редакцию и экспортёр B3D.')
    })
  await publish(target, bytes, inputs)
  return report
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))))
} catch (error) {
  const message = error instanceof SketchError ? error.message :
    error.code === 'EEXIST' ? occupied : 'Не удалось выгрузить эскиз. Проверьте файлы редакции и доступ к папке.'
  console.error(JSON.stringify({error: message}))
  process.exitCode = 1
}
