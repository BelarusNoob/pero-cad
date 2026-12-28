import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { checkSavedControls, localPath, savedRecipePath } from './cli-files.mjs'

export class FileError extends Error {}
const invalidPath = 'Укажите локальный путь без ссылок и потоков.'
const changed = 'Во время выгрузки изменились файлы редакции или путь. Повторите проверку.'
export const occupied = 'Файл уже существует. Выберите новое имя эскиза.'
const stat = file => lstat(file, {bigint: true})
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino
const sameInput = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

function pathSyntax(path, absolute = false) {
  const drive = process.platform === 'win32' && /^[a-z]:[\\/]/iu.test(path)
  if (!path || /^[\\/]{2}|[\x00-\x1f]/u.test(path) || (drive ? path.slice(2) : path).includes(':') ||
    (absolute && (!isAbsolute(path) || (process.platform === 'win32' && !drive)))) throw new FileError(invalidPath)
}

async function local(path, directory = false) {
  pathSyntax(path)
  try { return await localPath(path, 'файлу', directory) }
  catch { throw new FileError(invalidPath) }
}

async function readExactly(file, size) {
  const bytes = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const {bytesRead} = await file.read(bytes, offset, size - offset, offset)
    if (!bytesRead) throw new FileError(changed)
    offset += bytesRead
  }
  return bytes
}

export async function readBytes(path, limit, inputs, sizeError = 'Проверьте размер файлов редакции и требований.') {
  const full = await local(path)
  const before = await stat(full)
  if (!before.isFile() || !before.size || before.size > BigInt(limit))
    throw new FileError(sizeError)
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!sameInput(before, await file.stat({bigint: true}))) throw new FileError(changed)
    const bytes = await readExactly(file, Number(before.size))
    inputs.set(full, before)
    return bytes
  } finally { await file.close() }
}

export function decodeJson(bytes) {
  try { return new TextDecoder('utf-8', {fatal: true}).decode(bytes) }
  catch { throw new FileError('Проверьте кодировку UTF-8 файла JSON.') }
}

export async function destination(path, assembly = false) {
  pathSyntax(path, true)
  const name = basename(path)
  if (assembly) {
    if (!/^ПРОВЕРКА-(?!\s)[^\\/:*?"<>|]+(?<!\s)\.b3d$/u.test(name) || /[\\/]$/u.test(path))
      throw new FileError('Укажите имя нового файла вида ПРОВЕРКА-модель.b3d.')
  } else if (!/^ЭСКИЗ-(?!\s)[^\\/:*?"<>|]+\.b3d$/u.test(name) || /[\\/]$/u.test(path))
    throw new FileError('Укажите имя нового файла вида ЭСКИЗ-модель.b3d.')
  const directory = await local(dirname(path), true)
  if (directory.split(sep).some(part => /^v\d{3,}$/iu.test(part)))
    throw new FileError(assembly ? 'Сохраните копию вне папок редакций.' : 'Сохраните эскиз вне папок редакций.')
  if (await stat(path).catch(error => { if (error.code !== 'ENOENT') throw error }))
    throw new FileError(assembly ? 'Файл уже существует. Выберите новое имя копии.' : occupied)
  return {directory, folder: await stat(directory), name}
}

export async function checkInputs(inputs) {
  for (const [path, before] of inputs) {
    if (before === undefined) {
      // Если при чтении рецепта не было, его появление тоже меняет исходную редакцию.
      if (await stat(path).catch(error => { if (error.code !== 'ENOENT') throw error })) throw new FileError(changed)
    } else if (!sameInput(before, await stat(await local(path)))) throw new FileError(changed)
  }
}

// Жёсткая ссылка публикует целый проверенный файл только под свободным именем.
export async function publish({directory, name, folder}, bytes, inputs) {
  const checkDirectory = async () => {
    if (!sameFile(folder, await stat(await local(directory, true)))) throw new FileError(changed)
  }
  await checkDirectory()
  // В конце работы CLI привязываем относительные имена к уже проверенной папке.
  process.chdir(directory)
  if (!sameFile(folder, await stat('.'))) throw new FileError(changed)
  const temp = randomUUID() + '.tmp'
  const file = await open(temp, 'wx+', 0o600)
  try {
    await file.writeFile(bytes)
    await file.sync()
    await checkInputs(inputs)
    await checkDirectory()
    const before = await file.stat({bigint: true})
    if (before.size !== BigInt(bytes.length) || !(await readExactly(file, bytes.length)).equals(bytes) ||
      !sameInput(before, await stat(temp))) throw new FileError(changed)
    await link(temp, name)
  } finally {
    try {
      if (sameFile(await file.stat({bigint: true}), await stat(temp))) await unlink(temp)
    } finally { await file.close() }
  }
}

export async function readRevision(revision, measurements, inputs, {parse = JSON.parse, assembly = false} = {}) {
  function parseFile(bytes) {
    try { return parse(decodeJson(bytes)) }
    catch { throw new FileError('Проверьте JSON файлов редакции и требований.') }
  }
  async function readJson(path, limit) {
    if (!/\.json$/iu.test(path)) throw new FileError('Укажите файл требований в формате JSON.')
    return parseFile(await readBytes(path, limit, inputs))
  }
  const directory = await local(revision, true)
  const version = basename(directory)
  const metadataBytes = await readBytes(join(directory, 'metadata.json'), 1024 * 1024, inputs)
  const metadata = parseFile(metadataBytes)
  if (!/^v(?:00[1-9]|0[1-9]\d|[1-9]\d{2,})$/u.test(version) || metadata?.version !== version ||
    !Array.isArray(metadata.sources) || typeof metadata.createdAt !== 'string' || !Number.isFinite(Date.parse(metadata.createdAt)))
    throw new FileError('Проверьте номер редакции и metadata.json.')
  const spec = await readJson(join(directory, 'spec.json'), 2 * 1024 * 1024)
  const scene = await readJson(join(directory, 'scene.json'), 4 * 1024 * 1024)
  if (metadata.name !== scene?.name) throw new FileError('Сцена и metadata.json относятся к разным редакциям.')
  const recipeFile = await savedRecipePath(directory, metadata).catch(() => {
    throw new FileError('Сверьте файл рецепта и его отпечаток в metadata.json.')
  })
  const recipe = recipeFile ? await readJson(recipeFile, 2 * 1024 * 1024) : undefined
  if (!recipeFile) inputs.set(join(directory, 'recipe.json'), undefined)
  try { checkSavedControls(metadata, scene, recipe) }
  catch { throw new FileError('Сверьте рецепт и контрольные размеры в файлах исходной редакции.') }
  let requirements
  if (measurements !== undefined || assembly) {
    try { requirements = await readJson(measurements ?? join(directory, 'requirements.json'), 64 * 1024) }
    catch (error) {
      if (measurements === undefined && error.message === invalidPath)
        throw new FileError('Проверьте requirements.json в папке редакции или укажите локальный путь к файлу замеров без ссылок.')
      throw error
    }
  }
  const input = {spec, scene, recipe, requirements}
  if (!assembly) return input
  // Одинаковая геометрия может быть у разных проектов. Путь и метаданные
  // участвуют только в привязке плана и не покидают файловую команду.
  const localRevisionSha256 = createHash('sha256')
    .update(JSON.stringify(['approval-assembly-local-v1', await realpath(directory)]))
    .update(metadataBytes).digest('hex')
  return {...input, localRevisionSha256}
}

export async function exporterPath() {
  let executable = process.env.BAZIS_B3D_EXPORTER || 'pero-b3d-export'
  if (executable !== 'pero-b3d-export') {
    try {
      pathSyntax(executable, true)
      executable = await local(executable)
    } catch { throw new FileError('Проверьте путь к локальному экспортёру B3D.') }
  }
  return executable
}
