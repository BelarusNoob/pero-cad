import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { prepareNative, verifyNative, verifyPreparation } from '../../scripts/approval3d/native-capture.mjs'

const vec = (x, y, z) => ({ x, y, z })
const zero = vec(0, 0, 0)
const list = (...items) => ({ Count: items.length, Items: items, Objects: items })
const secret = 'Скрытый материал'
function fixture() {
  const common = { Name: secret, ArtPos: '', MaterialName: secret, List: false,
    Position: zero, GabMin: zero, GabMax: vec(1, 1, 1), NToGlobal: v => v, ToGlobal: v => v }
  const lines = [zero, vec(1, 0, 0), vec(1, 1, 0), vec(0, 1, 0)]
  const contour = { ...list(...lines.map((p, i) => ({
    Pos1: p, Pos2: lines[(i + 1) % 4], IsLine: () => true, AsLine() { return this }, ObjLength: () => 1,
  }))), Min: zero, Max: vec(1, 1, 0), Width: 1, Height: 1 }
  const panel = { ...common, UID: 11, AsPanel() { return this }, Thickness: 1, Contour: contour, Bent: false,
    Butts: {Count: 1, Butts: [{ ElemIndex: 2, Material: secret, Thickness: 1, Width: 22, Sign: '',
      ClipPanel: true, Allowance: 0, Overhung: 0, CutIndex: -1 }]}, Cuts: {Count: 1} }
  panel.Cuts[0] = {Panel: panel, Name: secret, Sign: '', CutType: 1, CutMode: 0, Thickness: 1, Contour: contour, Trajectory: list()}
  const hole = { Position: zero, Direction: vec(1, 0, 0), Diameter: 5, Depth: 12, DrillMode: 1 }
  const owner = { ...common, UID: 12, Holes: list(hole) }
  const group = { ...common, UID: 10, List: true, AsList() { return this }, ...list(panel, owner) }
  panel.Owner = owner.Owner = group
  return { Model: list(group), panel, owner, hole }
}
async function prepare(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'qa-native-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const input = { directory: join(root, 'пакет'), reference: Buffer.from('one'), candidate: Buffer.from('two'),
    revisionId: randomUUID(), ...options }
  return { ...input, ...await prepareNative(input) }
}
function envelope(...pairs) {
  return {request_id: randomUUID(), protocol_version: 1, state:'succeeded', ok:true, completed_count:pairs.length,
    partial:false, mutation_state:'changed', results:pairs.map(([action,result],index)=>({index,action,status:'succeeded',result}))}
}
async function simulate(input, stage, mutate = () => {}) {
  const path = ext => join(input.directory, stage + ext)
  const {commands} = JSON.parse(await readFile(path('.args.json'), 'utf8'))
  assert.deepEqual(commands.map(c=>c.action), ['load_model','inspect_model'])
  const filepath = commands[0].params.filepath
  const scene = fixture()
  mutate(scene)
  const code = await readFile(path('.js'), 'utf8')
  assert.doesNotMatch(code, /\b(?:Build|Commit|Undo|Evaluate|DrillHoles|Delete|SaveModel|LoadModel|Execute|Selected)\b/)
  const execution = envelope(['diagnostic_script',{ok:true}])
  let snapshot
  runInNewContext(code, {
    Model:scene.Model, Action:{ModelFilename:filepath}, NewVector:vec, batchRequest:execution,
    batchStringify: JSON.stringify, system:{fileExists:()=>false, writeTextFile(p,raw){
      assert.equal(p.replaceAll('\\','/'), path('.json').replaceAll('\\','/'))
      assert.equal(snapshot,undefined)
      snapshot = JSON.parse(raw)
    }},
  }, {timeout: 1000})
  const objects = snapshot.objects.map(r=>({uid:r.uid, name:r.name, type:r.is_list?'list':r.type==='hole_owner'?'object':r.type,
    path:r.path,parent_path:r.parent_path??'',position:r.position,bounds:r.bounds,unavailable_fields:[],
    ...(r.type==='panel'?{bent:r.bent,material:r.material,thickness:r.thickness,
      contour:{count:4,width:1,height:1}}:{})}))
  const inspect = {ok:true, units:'mm', model_filename:filepath, truncated:false, count:3, object_count:3,
    root_count:scene.Model.Count, panel_count:1, unavailable_fields:[], objects}
  const batch = envelope(['load_model',{ok:true,filepath,verification:'API call completed'}],['inspect_model',inspect])
  const open = {server:{name:'bazis-batch-bridge'},tool:'bazis_execute_batch',response:{isError:false,
    structuredContent:batch,content:[{type:'text',text:JSON.stringify(batch)}]}}
  await writeFile(path('.open.json'), JSON.stringify(open))
  const journal = {ok:true,request_id:execution.request_id, execution, started_at:Date.now()/1000,
    script:path('.js'),result_path:path('.json'), result_encoding:'utf-8-sig',result:snapshot}
  async function save(){
    await writeFile(path('.json'), JSON.stringify(snapshot))
    await writeFile(path('.journal.json'), JSON.stringify(journal))
  }
  await save()
  return {journal, open, snapshot, save, path, filepath}
}
test('Одно подтверждение нельзя использовать как другое решение для той же редакции', async t => {
  const input = await prepare(t, { decisionId: randomUUID() })
  await verifyPreparation(input)
  await assert.rejects(verifyPreparation({...input, decisionId: randomUUID()}))
  await assert.rejects(verifyPreparation({...input, decisionId: undefined}))
  await assert.rejects(prepare(t, { decisionId: randomUUID(), revisionId: undefined }))
})

test('До запуска проверяются обе копии, задания открытия, шаблоны, редакция и исходный хеш', async t => {
  const input = await prepare(t)
  const manifest = await verifyPreparation(input)
  assert.equal(manifest.stages.a.capture.stage, 'a')
  assert.equal(manifest.stages.b.capture.stage, 'b')
  await assert.rejects(verifyPreparation({...input, revisionId: randomUUID()}))
  await assert.rejects(verifyPreparation({...input, manifestSha256: undefined}))
  for (const file of ['a.args.json','b.js','manifest.json']) {
    const path = join(input.directory, file)
    const bytes = await readFile(path)
    await writeFile(path, 'changed')
    await assert.rejects(verifyPreparation(input))
    await writeFile(path, bytes)
  }
  await writeFile(manifest.stages.b.model, 'changed')
  await assert.rejects(verifyPreparation(input))
})
test('Две копии и журналы подтверждают только видимые поля, без публичных строк', async t=>{
  const input = await prepare(t)
  const a = await simulate(input,'a'), b = await simulate(input,'b')
  assert.notEqual(a.filepath,b.filepath)
  const report = await verifyNative(input)
  const hash = createHash('sha256').update(JSON.stringify([
    [10,0,0,0,0,null,null,null,[]],
    [11,1,1,1,0,10,1,secret,[]],
    [12,0,0,0,1,10,null,null,[[5,12,1,0,0,0,1,0,0]]],
  ])).digest('hex')
  assert.deepEqual(report.identity,{before:hash,after:hash})
  assert.equal(report.before.objects,3)
  assert.equal(report.after.holes,1)
  assert.equal(report.before.panelsWithoutHolesAccess,1)
  assert.equal(report.physicalDrillingVerified,false)
  assert.equal(report.connectionsVerified,false)
  assert.equal(report.issues,0)
  assert.equal(report.differences,0)
  assert(!JSON.stringify(report).includes(secret))
  await assert.rejects(prepareNative(input))
  await assert.rejects(verifyNative({...input, revisionId:randomUUID()}))
  await assert.rejects(verifyNative({...input, candidate:Buffer.from('other')}))
  await assert.rejects(verifyNative({...input, material:{uid:11,expected:'x'}}))
  await assert.rejects(verifyNative({...input,manifestSha256:'0'.repeat(64)}))
  await writeFile(b.filepath,'bad')
  await assert.rejects(verifyNative(input))
})
test('Усечение, повтор UUID и изменение профиля открытия исключают приёмку',async t=>{
  const input = await prepare(t)
  const a = await simulate(input,'a'), b = await simulate(input,'b')
  const original = JSON.stringify(b.open)
  for(const change of [
    payload=>{payload.results[1].result.truncated=true},
    payload=>{payload.results[0].result.filepath=a.filepath},
    payload=>{payload.results[1].result.objects[1].uid=55},
    payload=>{payload.request_id=a.journal.request_id},
    payload=>{payload.partial=true},
  ]){
    const open=JSON.parse(original)
    change(open.response.structuredContent)
    open.response.content[0].text=JSON.stringify(open.response.structuredContent)
    await writeFile(b.path('.open.json'),JSON.stringify(open))
    await assert.rejects(verifyNative(input))
  }
  await writeFile(b.path('.open.json'),original)
  b.journal.started_at=1
  await b.save()
  await assert.rejects(verifyNative(input))
  b.journal.started_at=Date.now()/1000
  b.journal.result=a.snapshot
  await b.save()
  await assert.rejects(verifyNative(input))
})
test('Видны замена отверстия, потеря крепежа, сдвиг, кромка, выборка и разница меньше микрона',async t=>{
  const input=await prepare(t)
  await simulate(input,'a')
  for(const mutate of [
    s=>{s.hole.Diameter=6},s=>{delete s.owner.Holes},s=>{s.owner.Position=vec(1,0,0)},
    s=>{s.panel.Butts.Butts[0].ElemIndex=0},s=>{s.panel.Cuts[0].Thickness+=1e-10},
  ]){
    await simulate(input,'b',mutate)
    assert((await verifyNative(input)).differences>0)
  }
})
test('Отсутствующие обязательные значения не проходят даже при двух одинаковых снимках',async t=>{
  const input=await prepare(t)
  for (const stage of ['a','b']) await simulate(input,stage,s=>{delete s.hole.Direction})
  const result=await verifyNative(input)
  assert(result.issues>0)
})
test('Разрешена только заданная смена материала на одной панели',async t=>{
  const input=await prepare(t,{material:{uid:11,expected:'Дуб'}})
  await simulate(input,'a')
  await simulate(input,'b')
  assert((await verifyNative(input)).differences>0)
  await simulate(input,'b',s=>{s.panel.MaterialName='Дуб'})
  assert.equal((await verifyNative(input)).differences,0)
  await simulate(input,'b',s=>{s.panel.MaterialName='Дуб';s.hole.Depth++})
  assert((await verifyNative(input)).differences>0)
})

test('Усечение коллекций, неверные связи и неверные счётчики отражаются отдельно', async t => {
  const input = await prepare(t)
  await simulate(input, 'a')
  for (const corrupt of [
    r => { r.objects[2].holes[0].owner_uid = 11 },
    r => { r.objects[2].holes[0].position_global[1] = 15 },
    r => { r.objects[2].native_parent_uid = 11 },
    r => { r.objects[1].butts[0].elem_index = 45 },
    r => { r.objects[1].cuts[0].panel_uid = 12 },
    r => { r.objects[1].cuts[0].profile.elements = [] },
    r => { r.hole_count++ },
    r => { r.classes.panel.count++ },
    r => { r.objects[2].holes = null },
  ]) {
    const b = await simulate(input, 'b')
    corrupt(b.snapshot)
    await b.save()
    assert((await verifyNative(input)).issues > 0, String(corrupt))
  }
})

test('Проверка отклоняет подмену сценария и изменение идентификатора этапа внутри снимка', async t => {
  const input = await prepare(t)
  await simulate(input, 'a')
  const b = await simulate(input, 'b')
  b.snapshot.capture.stage = 'a'
  await b.save()
  await assert.rejects(verifyNative(input))
  b.snapshot.capture.stage = 'b'
  await b.save()
  await writeFile(b.path('.js'), 'changed')
  await assert.rejects(verifyNative(input))
})

test('Нулевая глубина и неизвестный код сверления блокируют даже совпадающие записи', async t => {
  const input = await prepare(t)
  for (const change of [{Depth: 0}, {Depth: -1}, {DrillMode: 0}, {DrillMode: 3}, {Diameter: 0}]) {
    for (const stage of ['a','b']) await simulate(input, stage, s => Object.assign(s.hole, change))
    assert((await verifyNative(input)).issues > 0)
  }
})
test('Свойство и метод IsFastener дают одинаковый признак на самом списке', async t => {
  const input = await prepare(t)
  for (const flag of [false, true]) {
    let reads = 0, calls = 0
    const a = await simulate(input, 'a', s => { s.Model.Objects[0].IsFastener = flag })
    const b = await simulate(input, 'b', s => {
      const group = s.Model.Objects[0]
      Object.defineProperty(group, 'IsFastener', {get() {
        reads++
        function method() {
          assert.equal(this, group)
          assert.equal(arguments.length, 0)
          calls++
          return flag
        }
        method.call = () => { throw new Error('Вызвано постороннее свойство') }
        return method
      }})
      s.panel.IsFastener = s.owner.IsFastener = () => { calls++ }
    })
    assert.equal(b.snapshot.objects[0].is_fastener, flag)
    assert.equal(reads, 1)
    assert.equal(calls, 1)
    assert.deepEqual(b.snapshot.objects, a.snapshot.objects)
    assert.equal(b.snapshot.objects[0].type, flag ? 'compound_fastener' : 'list')
    assert.equal(b.snapshot.compound_fastener_count, flag ? 1 : 0)
    const report = await verifyNative(input)
    assert.equal(report.issues, 0)
    assert.equal(report.differences, 0)
  }
})

test('Ошибка метода IsFastener и любой результат кроме boolean блокируют даже совпадающие снимки', async t => {
  const input = await prepare(t)
  let nestedCalls = 0
  for (const value of [null, undefined, 0, 1, 'false', {}, () => { nestedCalls++ }]) {
    for (const stage of ['a','b']) {
      const {snapshot} = await simulate(input, stage, s => { s.Model.Objects[0].IsFastener = () => value })
      assert.equal(snapshot.objects[0].is_fastener, null)
      assert.equal(snapshot.classes.list.field_issues['IsFastener/invalid_boolean'], 1)
    }
    const report = await verifyNative(input)
    assert(report.issues > 0)
    assert(report.findings.some(f => f.code === 'native_fastener_flag'))
  }
  assert.equal(nestedCalls, 0)
  function fail() { throw new Error('Ошибка чтения') }
  for (const descriptor of [{value: fail}, {get: fail}]) {
    for (const stage of ['a','b']) {
      const {snapshot} = await simulate(input, stage, s => {
        Object.defineProperty(s.Model.Objects[0], 'IsFastener', descriptor)
      })
      assert.equal(snapshot.classes.list.field_issues['IsFastener/read_error'], 1)
    }
    assert((await verifyNative(input)).issues > 0)
  }
})

test('Отсутствующий IsFastener остаётся недоступным у списка', async t => {
  const input = await prepare(t)
  for (const stage of ['a','b']) {
    const {snapshot} = await simulate(input, stage)
    assert.equal(snapshot.objects[0].is_fastener, null)
    assert.equal(snapshot.classes.list.field_issues['IsFastener/unavailable'], 1)
  }
  const report = await verifyNative(input)
  assert.equal(report.issues, 0)
  assert.equal(report.after.unavailableFastenerFlags, 1)
})

test('Нечитаемый признак фурнитуры учитывается и блокирует проверку', async t => {
  const input = await prepare(t)
  for (const stage of ['a','b']) await simulate(input, stage, s => { s.Model.Objects[0].IsFastener = 1 })
  const check = await verifyNative(input)
  assert.equal(check.before.invalidFastenerFlags, 1)
  assert.equal(check.after.invalidFastenerFlags, 1)
  assert(check.findings.some(f => f.code === 'native_fastener_flag'))
  assert(check.issues > 0)
})
test('Если список потерял поле или причину отсутствия, согласованные счётчики не спасают', async t => {
  const input = await prepare(t)
  await simulate(input, 'a')
  for (const key of ['material', 'is_fastener']) {
    const b = await simulate(input, 'b')
    const row = b.snapshot.objects[0]
    row.issues = row.issues.filter(([name]) => name !== 'IsFastener')
    delete b.snapshot.classes.list.field_issues['IsFastener/unavailable']
    if (key === 'material') {
      row.is_fastener = false
      row.material = null
    } else delete row.is_fastener
    await b.save()
    assert((await verifyNative(input)).issues > 0)
  }
})
test('Повреждённые значения длины и UID не попадают в сводку', async t => {
  const input = await prepare(t)
  await simulate(input, 'a')
  const b = await simulate(input, 'b')
  const panel = b.snapshot.objects[1]
  panel.butts = panel.cuts = {length: secret}
  await b.save()
  const check = await verifyNative(input)
  assert(check.issues > 0)
  assert.equal(check.after.butts, 0)
  assert.equal(check.after.cuts, 0)
  assert(!JSON.stringify(check).includes(secret))
  panel.uid = secret
  await b.save()
  await assert.rejects(verifyNative(input), error => !String(error).includes(secret))
})
test('При открытии критичный пропуск нельзя закрыть последующим снимком', async t => {
  const input = await prepare(t)
  await simulate(input, 'a')
  const b = await simulate(input, 'b')
  const response = b.open.response
  const rows = response.structuredContent.results[1].result.objects
  for (const [index,fields] of [[1,['Material']], [2,['UID']], [0,['AsPanel','Position']]]) {
    rows.forEach(r => { r.unavailable_fields = [] })
    rows[index].unavailable_fields = fields
    response.content[0].text = JSON.stringify(response.structuredContent)
    await writeFile(b.path('.open.json'), JSON.stringify(b.open))
    await assert.rejects(verifyNative(input))
  }
})

test('Одинаковые подмены на двух сторонах меняют контрольную сумму сравнения с B3D', async t => {
  const input = await prepare(t)
  async function both(change) {
    for (const stage of ['a','b']) await simulate(input, stage, change)
    const result = await verifyNative(input)
    assert.equal(result.issues, 0)
    assert.equal(result.differences, 0)
    assert.equal(result.identity.before, result.identity.after)
    return result.identity.before
  }
  const original = await both()
  for (const change of [
    s => { s.panel.MaterialName = 'Дуб' },
    s => { s.panel.Thickness++ },
    s => { s.hole.Diameter++ },
    s => { s.hole.Depth++ },
    s => { s.hole.DrillMode = 2 },
    s => { s.hole.Position = vec(1, 0, 0) },
    s => { s.hole.Direction = vec(0, 0, 1) },
    s => {
      const group = s.Model.Objects[0]
      group.Count = 1
      s.Model = list(group, s.owner)
      delete s.owner.Owner
    },
  ]) assert.notEqual(await both(change), original)
  assert.equal(await both(s => { s.panel.Name = 'Панель' }), original)
})
