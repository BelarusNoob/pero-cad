import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { checkSavedControls, jsonHash, localPath, readLocalJson, sameJson } from './cli-files.mjs'
import { assertControlDimensionsPreserved, measureControlDimensions } from './geometry-controls.mjs'
import { searchConstructions } from '../../packages/web-model/src/construction-search.ts'

const parseJson = source => JSON.parse(source.replace(/^\uFEFF/, ''))
const readJson = async file => parseJson(await readFile(file, 'utf8'))

function counts(values) {
  const grouped = Object.groupBy(values, value => value)
  return Object.fromEntries(Object.entries(grouped).map(([key, group]) => [key, group.length]))
}

function describe({ id, family, scope, width, height, depth, boxes, tags, completed, coverage }) {
  const roles = counts(boxes.map(box => box.role))
  const thickness = counts(boxes.map(box => box.thickness).filter(mm => mm > 0))
  const features = [...new Set([...tags, ...Object.keys(roles)])].filter(term =>
    ['Полка', 'Цоколь', 'Перегородка', 'Фасад', 'Ящик', 'Задняя стенка', 'Тумба'].includes(term))
  return { id, family, scope, completed, coverage, size: [width, height, depth], parts: boxes.length, roles, thickness, features }
}

async function search(file, query, ...dimensions) {
  if (!file || !/[а-яёa-z0-9]{2}/iu.test(query ?? '')) throw new Error('Укажите путь к индексу и поисковый запрос.')
  if (dimensions.length && (dimensions.length !== 3 || dimensions.some(x => !Number.isFinite(+x) || +x <= 0))) {
    throw new Error('Укажите все три размера в мм по порядку ширина, высота, глубина или опустите их.')
  }
  const [width, height, depth] = dimensions.map(Number)
  const index = await readJson(file)
  if (index?.version !== 1 || !Array.isArray(index.cards)) throw new Error('Ожидается индекс PERO версии 1 с массивом cards.')
  const options = index.cards.filter(card => card.kind === 'b3d' && card.boxes.length)
  const matches = []
  const patterns = new Set()
  const sources = new Set()
  for (const card of searchConstructions(options, { query, width, height, depth })) {
    if (patterns.has(card.pattern) || sources.has(card.source)) continue
    sources.add(card.source)
    patterns.add(card.pattern)
    matches.push(describe(card))
    if (matches.length === 5) break
  }
  const frequency = counts(matches.flatMap(m => m.features))
  const observations = Object.entries(frequency).map(([term, n]) => `${term} (${n} из ${matches.length})`)
  const hint = observations.length
    ? 'В аналогах встречаются ' + observations.join(', ') + '. Скрытое наполнение требует подтверждения.'
    : 'В выбранном индексе нет подтверждения скрытого наполнения.'
  return { matches, hint }
}

const json = value => JSON.stringify(value, null, 2) + '\n'
const ordinal = version => Number(version.slice(1))
const versionName = n => 'v' + String(n).padStart(3, '0')

async function versions(folder) {
  const entries = await readdir(folder, {withFileTypes: true})
  const names = []
  for (const entry of entries) {
    if (!/^v\d{3,}$/.test(entry.name)) continue
    if (!entry.isDirectory()) throw new Error('Вместо папки редакции найден файл или ссылка ' + entry.name)
    names.push(entry.name)
  }
  return names.sort((a, b) => ordinal(a) - ordinal(b))
}

async function readMetadata(folder, version) {
  const metadata = await readLocalJson(join(folder, version, 'metadata.json'), 'metadata.json')
  if (metadata?.version !== version || !metadata.createdAt || !Array.isArray(metadata.sources)) {
    throw new Error('Не удалось распознать редакцию ' + version + '. Проверьте путь проекта.')
  }
  return metadata
}

async function history(folder) {
  const revisions = []
  for (const version of await versions(folder)) {
    const directory = resolve(folder, version)
    const metadata = await readMetadata(folder, version)
    revisions.push({...metadata, directory, html: join(directory, 'index.html')})
  }
  return {revisions}
}

function compareItems(previous, current, extra = () => false) {
  const before = new Map((previous ?? []).map(item => [item.id, item]))
  const added = [], changed = []
  for (const item of current) {
    const {id} = item
    const old = before.get(id)
    if (!old) added.push(id)
    else {
      if (extra(old, item) || !same(old, item)) changed.push(id)
      before.delete(id)
    }
  }
  return {added, removed: [...before.keys()], changed}
}

function changesSince(previous, scene) {
  const materials = [], palette = Object.create(null)
  const parts = compareItems(previous?.parts, scene.parts, (old, part) => {
    const from = old.material, to = part.material
    if (from === to) {
      if (same(previous.materials[from], scene.materials[to])) return false
      palette[to] = {from: previous.materials[from], to: scene.materials[to]}
    }
    materials.push({id: part.id, from, to})
    return true
  })
  const motions = compareItems(previous?.motions, scene.motions)
  return {...parts, materials, palette, motions}
}

async function build(command, file, folder, ...args) {
  if (!file || !folder || folder.startsWith('--')) throw new Error('Укажите файл JSON и папку проекта.')
  const { compile, inspect } = await import('./geometry.mjs')
  const source = await readFile(file, 'utf8')
  const input = parseJson(source)
  const recipe = command === 'recipe' ? await import('./cli-recipe.mjs') : undefined
  const spec = recipe ? recipe.toSpec(input) : input
  const scene = compile(spec)
  const checks = inspect(scene)
  if (!checks.ok) throw new Error(checks.errors.join('\n'))
  recipe?.checkSizes(input, scene, checks)
  const inputs = []
  let note = ''
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i], value = args[i + 1]
    if (!value || value.startsWith('--')) throw new Error('Укажите значение параметра ' + option)
    if (option === '--note') note = value
    else if (option === '--source') {
      const sha256 = createHash('sha256').update(await readFile(value)).digest('hex')
      inputs.push({name: basename(value), sha256})
    } else throw new Error('Неизвестный параметр ' + option)
  }
  return save(folder, {spec, scene, checks, recipeSource: recipe && source}, {note, inputs})
}

async function resize(directory, parameters, ...args) {
  if (!directory || !parameters || parameters.startsWith('--'))
    throw new Error('Укажите папку исходной редакции и файл замеров requirements.json.')
  let note, file
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i], value = args[i + 1]
    if (!value || value.startsWith('--')) throw new Error('Укажите значение параметра ' + option)
    if (option === '--note' && !note) note = value
    else if (option === '--recipe' && !file) file = value
    else throw new Error('Неизвестный или повторный параметр ' + option)
  }
  const base = await localPath(directory, 'исходной редакции', true)
  const folder = dirname(base), version = basename(base)
  if (!(await versions(folder)).includes(version)) throw new Error('Укажите папку редакции вида v001.')
  const metadata = await readMetadata(folder, version)
  const spec = await readLocalJson(join(base, 'spec.json'), 'spec.json')
  const before = await readLocalJson(join(base, 'scene.json'), 'scene.json')
  const hasRecipe = (await readdir(base)).includes('recipe.json')
  if (!hasRecipe && !file) throw new Error('Нет recipe.json. После перекраски укажите исходный рецепт через --recipe.')
  const recipe = await readLocalJson(hasRecipe ? join(base, 'recipe.json') : file, 'recipe.json')
  if (hasRecipe && file && !same(recipe, await readLocalJson(file, 'base-recipe.json')))
    throw new Error('Рецепт не совпадает с сохранённым в исходной редакции.')
  checkSavedControls(metadata, before, recipe)
  const {checkApproval, resizeApprovalRecipe} = await import('../../apps/api/src/web/approval3d-ai.ts')
  const {parseRequirements} = await import('../../apps/api/src/web/approval3d-requirements.ts')
  const {inspect} = await import('./geometry.mjs')
  const requirements = parseRequirements(await readLocalJson(parameters, 'requirements.json'))
  if (!sameJson(before, checkApproval(spec).scene))
    throw new Error('Сохранённая сцена расходится со спецификацией исходной редакции.')
  const next = resizeApprovalRecipe(spec, recipe, requirements)
  return save(folder, {...next, checks: inspect(next.scene), recipeSource: json(next.recipe)},
    {note, parent: {metadata, before}})
}

async function publish(draft, directory) {
  // В Windows новый каталог иногда кратко занят после закрытия последнего файла.
  for (let attempt = 0; ; attempt++) {
    if (existsSync(directory)) throw new Error('Редакция уже существует.')
    try { return await rename(draft, directory) }
    catch (error) {
      if (process.platform !== 'win32' || attempt >= 3 || !['EPERM', 'EBUSY'].includes(error.code)) throw error
      await delay(50 * (attempt + 1))
    }
  }
}

async function previousScene(directory, metadata) {
  const scene = await readLocalJson(join(directory, 'scene.json'), 'scene.json')
  if (metadata.controlDimensionsSha256 !== undefined || scene?.controlDimensions !== undefined) {
    const {compile} = await import('./geometry.mjs')
    const spec = await readLocalJson(join(directory, 'spec.json'), 'spec.json')
    const recipe = metadata.recipeSha256 ? await readLocalJson(join(directory, 'recipe.json'), 'recipe.json') : undefined
    checkSavedControls(metadata, scene, recipe)
    if (!sameJson(scene, compile(spec)))
      throw new Error('Сохранённая сцена расходится со спецификацией исходной редакции.')
    measureControlDimensions(scene)
  }
  return scene
}

async function save(folder, {spec, scene, checks, recipeSource}, {note = '', inputs = [], parent}) {
  if (!checks.ok) throw new Error(checks.errors.join('\n'))
  if (!parent) await mkdir(folder, {recursive: true})
  const revisions = await versions(folder)
  const latest = revisions.at(-1)
  const previous = parent?.metadata.version ?? latest
  if (parent) {
    if (!revisions.includes(previous) || revisions.some((v, i) => v !== versionName(i + 1)))
      throw new Error('В истории пропущена редакция. Проверьте проект перед пересчётом.')
    if (latest !== previous) await readMetadata(folder, latest)
  }
  const last = parent ? parent.metadata : previous && await readMetadata(folder, previous)
  const before = parent ? parent.before : previous && await previousScene(join(folder, previous), last)
  if (previous) assertControlDimensionsPreserved(before, scene)
  const {makeHtml} = await import('./viewer.mjs')
  const html = await makeHtml(scene)
  const sources = [...(last?.sources ?? [])]
  for (const input of inputs) {
    if (!sources.some(s => s.sha256 === input.sha256)) sources.push(input)
  }
  const version = versionName(latest ? ordinal(latest) + 1 : 1)
  const directory = resolve(folder, version)
  const metadata = {version, previous: previous ?? null, name: scene.name, createdAt: new Date().toISOString(), note, sources}
  if (recipeSource) metadata.recipeSha256 = jsonHash(parseJson(recipeSource))
  if (scene.controlDimensions) metadata.controlDimensionsSha256 = jsonHash(scene.controlDimensions)
  const changes = changesSince(before, scene)
  // Каталог редакции становится видимым целиком, на том же диске, что и проект.
  const draft = await mkdtemp(join(folder, '.draft-'))
  try {
    if (recipeSource) await writeFile(join(draft, 'recipe.json'), recipeSource)
    for (const [name, data] of Object.entries({spec, scene, checks, changes, metadata})) {
      await writeFile(join(draft, name + '.json'), json(data))
    }
    await writeFile(join(draft, 'index.html'), html)
    await publish(draft, directory)
  } catch (error) {
    await rm(draft, {recursive: true, force: true})
    if (existsSync(directory)) throw new Error('Другой процесс уже создал ' + version + '. Сверьте историю перед повторной сборкой.')
    throw error
  }
  return {version, directory, html: join(directory, 'index.html'), checks, changes}
}

async function main(command, ...args) {
  if (command === 'search') return search(...args)
  if (command === 'build' || command === 'recipe') return build(command, ...args)
  if (command === 'resize') return resize(...args)
  if (command === 'history' && args.length === 1) return history(...args)
  throw new Error('Укажите команду search <index.json> <слово> [W H D], build <spec.json> <проект>, recipe <recipe.json> <проект>, resize <проект/v001> <requirements.json> [--note <текст>] [--recipe <base-recipe.json>] или history <проект>. Для build и recipe доступны --source <фото> и --note <текст>.')
}

try {
  console.log(JSON.stringify(await main(...process.argv.slice(2)), null, 2))
} catch (error) {
  console.error(JSON.stringify({ error: error.message }))
  process.exitCode = 1
}
