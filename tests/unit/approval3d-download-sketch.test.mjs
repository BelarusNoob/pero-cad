import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { tsImport } from 'tsx/esm/api'
import { makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs'

const { readSketch } = await tsImport('../../apps/web/src/approval3d-sketch.ts', import.meta.url)
const panel = { size: [400, 300, 18], radius: 0 }
const revision = { id: randomUUID(), number: 2, scene: { parts: [panel, panel, panel], motions: [{}] } }
const project = { id: randomUUID(), currentId: randomUUID(), revision }
const name = 'ЭСКИЗ-редакция-2.b3d'
const bytes = makeWorkshopB3dFixture({})
const sha256 = value => createHash('sha256').update(value).digest('hex')
const headers = {
  'Content-Type': 'application/octet-stream',
  'Cache-Control': 'no-store',
  'Content-Disposition': `attachment; filename="SKETCH-rev-2.b3d"; filename*=UTF-8''${encodeURIComponent(name)}`,
  'X-Pero-Sketch-Kind': 'approval-sketch',
  'X-Pero-Sketch-Revision': revision.id,
  'X-Pero-Sketch-Parts': '3',
  'X-Pero-Sketch-Motions': '1',
  'X-Pero-Sketch-Sha256': sha256(bytes),
  'X-Pero-Sketch-Warnings': 'incomplete=0,radii=0,extruded=0,turned=0',
}
const signal = new AbortController().signal

test('Запрашиваем только выбранную редакцию. Файл другой редакции из того же проекта отклоняем', async t => {
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    assert.equal(path, `/api/web/approval3d/projects/${project.id}/revisions/${revision.id}/sketch.b3d`)
    assert.equal(init.redirect, 'error')
    assert.equal(init.cache, 'no-store')
    assert.equal(init.signal, signal)
    assert.equal(init.body, undefined)
    return new Response(bytes, { headers: { ...headers, 'X-Pero-Sketch-Revision': project.currentId } })
  })
  await assert.rejects(readSketch(project, signal), /редакци/)
})

test('Сохраняем исходные байты, имя выбранной редакции и все особые ограничения', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes, { headers: {
    ...headers, 'X-Pero-Sketch-Warnings': 'incomplete=1,radii=2,extruded=1,turned=1',
  } }))
  const parts = [{ size: panel.size, grain: 'z' }, { shape: 'box', size: panel.size },
    { shape: 'sphere', size: [24, 24, 19] }]
  const { file, warnings } = await readSketch({ ...project, revision: {
    ...revision, scene: { ...revision.scene, parts },
  } }, signal)
  assert.equal(file.name, name)
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes)
  assert.deepEqual(warnings, { incomplete: true, radii: 2, extruded: 1, turned: 1 })
})

test('Отклоняем неверную привязку к сцене, имя, тип и противоречивые счётчики ограничений', async t => {
  let changes
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes, { headers: { ...headers, ...changes } }))
  for (changes of [
    { 'Content-Type': 'text/html' }, { 'Cache-Control': 'public' }, { 'Content-Disposition': 'inline' },
    { 'Content-Disposition': headers['Content-Disposition'].replace('rev-2', 'rev-3') },
    { 'X-Pero-Sketch-Kind': 'production' }, { 'X-Pero-Sketch-Parts': '4' }, { 'X-Pero-Sketch-Motions': '0' },
    ...['', 'incomplete=2,radii=0,extruded=0,turned=0', 'incomplete=1,radii=4,extruded=0,turned=0',
      'incomplete=0,radii=0,extruded=01,turned=0', 'incomplete=0,radii=0,extruded=0,turned=1,x=2']
      .map(value => ({ 'X-Pero-Sketch-Warnings': value })),
  ]) await assert.rejects(readSketch(project, signal), JSON.stringify(changes))
})

test('Проверяем формат BZ85, длину и настоящий SHA-256 исходных байтов до выдачи файла', async t => {
  let response
  t.mock.method(globalThis, 'fetch', async () => response)
  for (const hash of ['', 'a'.repeat(64), sha256(bytes).toUpperCase(), sha256(bytes).slice(1)]) {
    response = new Response(bytes, { headers: { ...headers, 'X-Pero-Sketch-Sha256': hash } })
    await assert.rejects(readSketch(project, signal))
  }
  for (const data of [Buffer.alloc(0), Buffer.from('BZ85 imitation'), bytes.subarray(0, 9)]) {
    response = new Response(data, { headers: { ...headers, 'X-Pero-Sketch-Sha256': sha256(data) } })
    await assert.rejects(readSketch(project, signal))
  }
  for (const length of ['1', '33554433']) {
    response = new Response(bytes, { headers: { ...headers, 'Content-Length': length } })
    await assert.rejects(readSketch(project, signal))
  }
  response = new Response(bytes, { status: 206, headers })
  await assert.rejects(readSketch(project, signal))
})

test('Останавливаем чтение потока больше 32 МиБ даже без объявленного размера', async t => {
  let sent = 0, cancelled = false
  const chunk = new Uint8Array(1024 ** 2)
  const stream = new ReadableStream({
    pull(controller) {
      if (++sent > 40) controller.close()
      else controller.enqueue(chunk)
    },
    cancel() { cancelled = true },
  })
  t.mock.method(globalThis, 'fetch', async () => new Response(stream, { headers }))
  await assert.rejects(readSketch(project, signal), /32 МиБ/)
  assert.equal(cancelled, true)
})

test('При отказе передаём пояснение сервера и не показываем содержимое чужого ответа', async t => {
  let response
  t.mock.method(globalThis, 'fetch', async () => response)
  for (const [status, error] of [
    [409, 'Размеры изменились.'],
    [422, 'Возможно пересечение деталей в закрытом виде или при открывании. Проверьте и уточните геометрию модели.'],
    [503, 'Экспортёр недоступен.'],
  ]) {
    response = Response.json({ error }, { status })
    await assert.rejects(readSketch(project, signal), { status, message: error })
  }
  for (const status of [401, 403, 404, 410]) {
    response = Response.json({ error: 'Данные чужой модели' }, { status })
    await assert.rejects(readSketch(project, signal), { status, message: 'Нет доступа к этой редакции.' })
  }
  response = new Response('<html>Ошибка</html>', { status: 503 })
  await assert.rejects(readSketch(project, signal), { status: 503, message: 'Сервис временно недоступен.' })
})

test('Уже полученный ответ после отмены запроса не превращается в скачивание', async t => {
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async () => {
    controller.abort()
    return new Response(bytes, { headers })
  })
  await assert.rejects(readSketch(project, controller.signal), { name: 'AbortError' })
})

test('При сжатии сверяем SHA-256 и лимит распакованного B3D, принимаем no-store в списке директив', async t => {
  // Браузер отдаёт распакованные байты, оставляя длину переданного по сети тела.
  const compressed = { 'Content-Encoding': 'gzip', 'Content-Length': '125', 'Cache-Control': 'private, No-Store, no-cache' }
  let invalid
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes, { headers: { ...headers, ...compressed, ...invalid } }))
  assert.equal((await readSketch(project, signal)).file.size, bytes.length)
  for (invalid of [{ 'X-Pero-Sketch-Sha256': 'c'.repeat(64) }, { 'Content-Encoding': 'identity' },
    { 'Cache-Control': 'x-no-store, private' }, { 'Cache-Control': 'private, no-store=0' }]) {
    await assert.rejects(readSketch(project, signal))
  }
})

test('Проверяем UUID и номер сохранённой редакции до запроса', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(bytes, { headers }))
  for (const invalid of [{ id: '..' }, { revision: { ...revision, id: '' } }, { revision: { ...revision, number: 0 } }])
    await assert.rejects(readSketch({ ...project, ...invalid }, signal), /редакци/)
  assert.equal(request.mock.callCount(), 0)
})

test('Отказ при ложных или пропущенных предупреждениях даже с верным SHA-256 и числом деталей', async t => {
  let response
  t.mock.method(globalThis, 'fetch', async () => response)
  async function check(part, counters) {
    response = new Response(bytes, { headers: {
      ...headers, 'X-Pero-Sketch-Parts': '1', 'X-Pero-Sketch-Warnings': 'incomplete=0,' + counters,
    } })
    const scene = { ...revision.scene, parts: [part] }
    return readSketch({ ...project, revision: { ...revision, scene } }, signal)
  }
  await assert.rejects(check(panel, 'radii=1,extruded=1,turned=1'), /редакци/)
  const none = 'radii=0,extruded=0,turned=0'
  const smooth = 'radii=1,extruded=0,turned=0'
  const extrusion = 'radii=0,extruded=1,turned=0'
  const profile = 'radii=0,extruded=0,turned=1'
  for (const [part, expected, wrong] of [
    [panel, none, smooth],
    [{ ...panel, radius: 2 }, none, smooth],
    [{ shape: 'box', size: panel.size }, smooth, none],
    [{ ...panel, grain: 'z' }, extrusion, none],
    [{ ...panel, grain: 'z', role: 'handle' }, none, extrusion],
    [{ ...panel, grain: 'x', size: [18, 18, 100] }, none, extrusion],
    [{ size: [10, 18, 100], grain: 'x' }, 'radii=1,extruded=1,turned=0', smooth],
    [{ shape: 'sphere', size: [24, 24, 19] }, profile, none],
    [{ shape: 'cylinder', size: [10, 18, 10] }, none, profile],
    [{ shape: 'prism', size: [35, 18, 15] }, none, smooth],
  ]) {
    await check(part, expected)
    await assert.rejects(check(part, wrong), /редакци/)
  }
})
