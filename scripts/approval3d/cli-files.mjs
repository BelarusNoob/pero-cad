import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join, parse, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assertControlDimensionsPreserved } from './geometry-controls.mjs'

export const jsonHash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')

// В сохранённой редакции файл рецепта и отпечаток должны присутствовать вместе.
export async function savedRecipePath(directory, metadata) {
  const file = join(directory, 'recipe.json')
  const hash = metadata.recipeSha256
  let entry
  try { entry = await lstat(file) }
  catch (error) {
    if (error.code === 'ENOENT' && hash === undefined) return
    throw new Error('Не удалось открыть рецепт исходной редакции.')
  }
  if (!entry.isFile() || entry.isSymbolicLink() || typeof hash !== 'string' || !/^[a-f0-9]{64}$/u.test(hash))
    throw new Error('Сверьте файл рецепта и его отпечаток в metadata.json.')
  return file
}

// Сцена содержит нормализованные определения. Отпечаток обнаружит потерю
// замеров даже при одновременной замене spec.json и scene.json.
export function checkSavedControls(metadata, scene, recipe) {
  const hash = metadata.controlDimensionsSha256
  if (hash !== undefined && (!scene?.controlDimensions || jsonHash(scene.controlDimensions) !== hash))
    throw new Error('В исходной редакции изменились контрольные размеры.')
  if (metadata.recipeSha256 && (!recipe || jsonHash(recipe) !== metadata.recipeSha256))
    throw new Error('Рецепт не совпадает с сохранённым в исходной редакции.')
  if (recipe !== undefined && (scene?.controlDimensions !== undefined || recipe?.controlDimensions !== undefined)) {
    assertControlDimensionsPreserved(scene, recipe)
    assertControlDimensionsPreserved(recipe, scene)
  }
}

// Сверяем именно те данные, которые можно сохранить в JSON. В памяти бывают -0 и поля со значением undefined.
export const sameJson = (saved, computed) => isDeepStrictEqual(saved, JSON.parse(JSON.stringify(computed)))

export async function localPath(path, label, directory = false) {
  const full = resolve(path)
  const {root} = parse(full)
  const parts = full.slice(root.length).split(sep)
  if (/^[\\/]{2}|^[a-z]+:\/\//iu.test(path) || /^[\\/]{2}/u.test(full) ||
      parts.some(p => !p || /[:\\]|[. ]$|^(?:con|nul|aux|prn|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(p))) {
    throw new Error('Укажите локальный путь к ' + label + '.')
  }
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const stat = await lstat(current).catch(() => undefined)
    if (!stat) throw new Error('Не удалось найти ' + label + '.')
    if (stat.isSymbolicLink()) throw new Error('Укажите путь без ссылок к ' + label + '.')
    if (current === full && !(directory ? stat.isDirectory() : stat.isFile())) {
      throw new Error('Проверьте путь к ' + label + '.')
    }
  }
  return full
}

export async function readLocalJson(path, label) {
  const file = await localPath(path, label)
  let text
  try { text = await readFile(file, 'utf8') }
  catch { throw new Error('Не удалось прочитать файл ' + label + '.') }
  try { return JSON.parse(text.replace(/^\uFEFF/u, '')) }
  catch { throw new Error('Проверьте JSON в файле ' + label + '.') }
}
