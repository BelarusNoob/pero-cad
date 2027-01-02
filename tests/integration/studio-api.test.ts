import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '@bazis/storage';
import { hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { sampleFixture } from '../../packages/web-model/tests/studio-runner-native-fixture.js';
import { installStudioRunners } from '../unit/studio-legacy-runner-native.js';
import { SessionArchive } from '../../studio/agent/archive.js';
import type { ScreenContext } from '../../studio/agent/screen-types.js';
import { SessionJournal, type Entry, type SessionKey } from '../../studio/agent/journal.js';
import {openStoredItem,type StudioBackend} from '../../studio/agent/service.js';
import type { Snapshot } from '../../studio/agent/workspace.js';
import { deliverArtifact } from '../../studio/kernel/delivery.js';
import {bodyDefinition} from '../unit/studio-hardware-body-fixture.js';
import {pivotDefinition} from '../unit/studio-pivot-fixture.js';
import {bearingBlock,bearingLibrary,pin} from '../unit/studio-bearing-block-fixture.js';
import {throughPanel,throughLibrary,throughSites} from '../unit/studio-through-block-fixture.js';
import type { KernelScene } from '../../studio/kernel/runtime/result.js';
import { registerApi } from '../../studio/server/api.js';
import {loadHardwareCatalog,type HardwareDefinition} from '../../studio/library/hardware-catalog.js';
import {makeHardwareTrial} from '../../studio/agent/hardware-tools.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {readGlbTriangles} from '../../packages/web-model/src/glb-artifact.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import { teamMayRun } from '../../studio/server/access.js';
import {installStudioJoints} from '../../studio/kernel/joint-native.js';
import {joint,teachingKit} from '../unit/studio-joint-native-fixture.js';
import {AssistantMessageEventStream} from '@earendil-works/pi-ai/utils/event-stream';
import type {AssistantMessage,ToolCall} from '@earendil-works/pi-ai';
import {DesignSession} from '../../studio/agent/session.js';
import {createDesigner} from '../../studio/agent/loop.js';
import {Workspace} from '../../studio/agent/workspace.js';
import {setup as mountSetup,turn as mountTurn,runner as rails,joints as layout,pulls,model as testModel}
  from '../unit/studio-mount-fixture.js';
import {section} from '../unit/studio-hardware-runners-fixture.js';
import {runnerSiteCatalog} from '../unit/studio-runner-site-fixture.js';

const db = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const exporter = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''),
  import.meta.url,
));
const url = (id: string) => '/studio-api/items/' + id;
const profile = { id: 'public', title: 'Пробный профиль', reasoning: 'high' };
const command = (text: string) => ({ id: randomUUID(), mode: 'now', profile: profile.id, input: { text } });
const vendor = 'https://service.test/v1';
const privateMarker = 'do-not-send-private-info';
const workspaceId = 'local';
const userId = 'engineer';

function mockReply() {
  const part = { id: 'sse', model: 'studio-test', object: 'chat.completion.chunk' };
  const events = [
    { ...part, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: privateMarker }, finish_reason: null }] },
    { ...part, choices: [{ index: 0, delta: { content: 'Проверил.' }, finish_reason: 'stop' }] },
    { ...part, choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n');
  return new Response(events.join('') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}

describe.skipIf(!db)('Локальный API студии', () => {
  const schema = 'studio_api_' + randomUUID().replaceAll('-', '');
  const app = Fastify();
  const onReport = vi.fn(async () => {});
  const fetchImpl = vi.fn<typeof fetch>(async () => mockReply());
  let directory: string;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let created = false;
  let journal: SessionJournal;
  let origin: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'pero-api-'));
    admin = new pg.Pool({ connectionString: db });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    created = true;
    pool = new pg.Pool({ connectionString: db, options: '-c search_path=' + schema + ',pg_catalog' });
    expect((await pool.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
    await migrate(pool, migrations);
    journal = new SessionJournal(pool);
    const backend: StudioBackend = {
      pool, exporter, privateArchive: directory,
      kernel: { runtime: 'vm', image: 'sha256:' + 'a'.repeat(64) },
      resolveProfile: (workspace, user, selected) => {
        if (workspace !== workspaceId || user !== userId || selected !== profile.id) throw new Error(privateMarker);
        return { provider: 'fixture', version: 'v1', model: 'studio-test', protocol: 'chat', baseUrl: vendor,
          secretRef: privateMarker, maxOutput: 4096, contextWindow: 16384, images: true, tariff: null };
      },
      resolver: async () => ({ provider: 'fixture', baseUrl: vendor, apiKey: privateMarker }),
      fetchImpl,
    };
    registerApi(app, { workspaceId, userId, profiles: [profile], backend, onReport });
    origin = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await app.close();
    await pool?.end();
    if (created) await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin?.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  // Байты для инженерных проверок берём из архива своей тестовой БД.
  // Они не проходят через пользовательские адреса выдачи.
  async function archivedAssembly(scope:SessionKey,jobId:string){
    const row=(await journal.read(scope)).find(({event})=>event.kind==='end'&&event.jobId===jobId&&event.status==='completed');
    const ref=row?.event.ref;
    if(typeof ref!=='string')throw Error('Нет записи завершённой сборки');
    const {trial}=await new SessionArchive(directory).load(scope,ref);
    if(!trial)throw Error('Нет файла сборки');
    return trial.b3d;
  }
  async function denied(response:Response){
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.has('content-disposition')).toBe(false);
    expect(await response.json()).toMatchObject({error:expect.stringContaining('инженерного заключения')});
  }
  const archivedRevision=(scope:SessionKey,revisionId:string)=>
    openStoredItem(scope,{pool,privateArchive:directory,exporter}).download(revisionId);

  function webOnly(workspace:string) {
    const web=Fastify();
    registerApi(web,{workspaceId:workspace,userId,profiles:[profile],execution:'external',
      backend:{pool,privateArchive:directory,exporter}});
    return web;
  }

  it('принимает задание без вычислителя и позволяет отменить его после перезапуска HTTP',async()=>{
    const scope={workspaceId:'external',itemId:randomUUID()};
    const path=url(scope.itemId);
    const picture=await sharp({create:{width:3,height:2,channels:3,background:'#625243'}}).png().toBuffer();
    const payload={...command(''),input:{images:[{type:'image',data:picture.toString('base64'),mimeType:'image/png'}]}};
    const first=webOnly(scope.workspaceId);
    try{
      expect((await first.inject({method:'POST',url:path+'/messages',payload})).statusCode).toBe(202);
    }finally{await first.close();}
    // Закрытие сервера дожидается всех встроенных обработчиков. Внешний работник ещё не запускался.
    expect((await journal.read(scope)).map(row=>row.event.kind)).toEqual(['input']);
    const second=webOnly(scope.workspaceId);
    try{
      expect((await second.inject({method:'POST',url:path+'/messages',payload})).statusCode).toBe(202);
      const queued=(await second.inject({url:path})).json();
      expect(queued.active).toBe(true);
      expect(queued.events).toHaveLength(1);
      expect((await second.inject({url:path+'/images/'+payload.id+'/0'})).rawPayload).toEqual(picture);
      expect((await second.inject({method:'POST',url:path+'/stop'})).statusCode).toBe(200);
      const stopped=(await second.inject({url:path})).json();
      expect(stopped.active).toBe(false);
      expect(stopped.events.at(-1)).toMatchObject({kind:'end',status:'cancelled'});
      const jobs=await pool.query('SELECT 1 FROM studio_usage_jobs WHERE workspace_id=$1 AND item_id=$2',
        [scope.workspaceId,scope.itemId]);
      expect(jobs.rowCount).toBe(0);
    }finally{await second.close();}
  });

  it.skipIf(!hasB3dExporter)('передаёт кадр сборки и уточнение только в закрытых сообщениях, отдельно от фото',async()=>{
    const scope={workspaceId:'screen',itemId:randomUUID()},path=url(scope.itemId);
    const {snapshot,library}=await mountSetup();
    const revisionId=randomUUID(),jobId=randomUUID();
    snapshot.id=revisionId;
    const seed=mountTurn(snapshot,library);
    await seed.run('assess_runner','r',rails);
    await seed.run('join_panels','j',layout);
    await seed.run('mount_hardware','m',{placements:pulls});
    const archive=new SessionArchive(directory);
    const ref=await archive.save(scope,{snapshot,history:seed.history,trial:seed.file});
    await journal.append(scope,0,'input',{kind:'input',id:'seed',userId,input:{text:'Пример'}});
    await journal.append(scope,1,'start/'+jobId,{kind:'start',id:'seed',jobId});
    let seq=2;
    for(const entry of seed.history){
      if(entry.role!=='toolResult')throw Error();
      await journal.append(scope,seq++,'progress/'+entry.toolCallId,{kind:'progress',jobId,
        activity:{type:'tool_end',tool:entry.toolName,id:entry.toolCallId,ok:true}});
    }
    await journal.append(scope,seq,'end/'+jobId,{kind:'end',jobId,ref,revisionId,status:'completed',parentId:null,hasAssembly:true});
    const web=webOnly(scope.workspaceId);
    const send=(payload:object,root=path)=>web.inject({method:'POST',url:root+'/messages',payload});
    const raster=(width:number,height:number)=>sharp({create:{width,height,channels:3,background:'#643211'}});
    const photo=await raster(4,5).png().toBuffer();
    const jpeg=(await raster(1280,2).jpeg().toBuffer()).toString('base64');
    const frame={jpeg,xray:false,grid:true,dimensions:true,selected:{id:'b3d-101',name:'Плита'},
      inspectionPair:['b3d-101','b3d-102'] as [string,string]};
    const screen:ScreenContext={revisionId,jobId,targetJobId:jobId,source:'assembly',turnSeq:seq+1,
      sha256:seed.file!.sha256,frame};
    const image={type:'image',mimeType:'image/png',data:photo.toString('base64')};
    const assembly={...command('Уточни цвет'),baseRevisionId:revisionId,baseJobId:jobId,screen,
      input:{text:'Уточни цвет',images:[image]}};
    const ask={question:'Какой цвет нужен?',options:['Белый','Зелёный']};
    let turns=0;
    async function work(){
      const session=new DesignSession(scope,{archive,journal,library,
        workspace:previous=>new Workspace(async()=>{throw Error('Неожиданный запуск');},exporter,previous),
        provider:()=>({model:{...testModel,input:['text','image']},streamFn:()=>{
          const stream=new AssistantMessageEventStream();
          const first=++turns===1;
          const response:AssistantMessage={role:'assistant',api:testModel.api,model:testModel.id,provider:testModel.provider,
            timestamp:1,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...testModel.cost,total:0}},
            stopReason:first?'toolUse':'stop',content:first?
              [{type:'toolCall',id:'ask',name:'ask_user',arguments:{questions:[ask]}}]:[{type:'text',text:'Запомнил'}]};
          stream.push({type:'start',partial:response});
          stream.push({type:'done',reason:first?'toolUse':'stop',message:response});
          stream.end();
          return stream;
        }}),
      });
      await session.work();
      return (await journal.read(scope)).at(-1)!;
    }
    try{
      expect([404,409]).toContain((await send(assembly,url(randomUUID()))).statusCode);
      expect((await send({...assembly,screen:{...screen,sha256:'f'.repeat(64)}})).statusCode).toBe(409);
      const tall=(await raster(3,1281).jpeg().toBuffer()).toString('base64');
      for(const invalid of [
        {...screen,source:'sketch'},{...screen,targetJobId:randomUUID()},{...screen,jobId:undefined},
        {...screen,targetJobId:undefined},{...screen,sha256:'bad'},{...screen,turnSeq:-1},
        {...screen,extra:'a'},...[
          {jpeg:image.data},{jpeg:'AAAA'},{jpeg:tall},{jpeg:'A'.repeat(1_400_004)},
          {jpeg:jpeg.slice(0,-16)},{xray:'yes'},{nested:1},{motions:[{id:'motion',open:2}]},
          {selected:{id:'b3d-101',name:'Плита',secret:1}},
          {inspectionPair:['a']},{inspectionPair:['a','a']},{inspectionPair:['b3d-101','a','b']},
          {inspectionPair:['b3d-101','b3d-101']},{inspectionPair:['b3d-102','b3d-101']},
        ].map(value=>({...screen,frame:{...frame,...value}})),
      ])expect((await send({...assembly,screen:invalid})).statusCode).toBe(400);
      expect((await send({...assembly,screen:undefined,input:{text:'Не вложение',screen}})).statusCode).toBe(400);
      expect(await journal.read(scope)).toHaveLength(seq+1);
      expect((await send(assembly)).statusCode).toBe(202);
      const entry=(await journal.read(scope)).at(-1)!.event;
      const archived=await archive.load(scope,String(entry.ref));
      expect(archived.screen).toEqual(screen);
      expect(JSON.stringify(archived.history)).not.toContain(jpeg);
      expect(JSON.stringify(entry)).not.toContain(jpeg);
      expect((await web.inject({url:path+'/images/'+assembly.id+'/0'})).rawPayload).toEqual(photo);
      expect((await web.inject({url:path+'/images/'+assembly.id+'/1'})).statusCode).toBe(404);
      const question=await work();
      expect(question.event).toMatchObject({kind:'end',status:'questions'});
      const follow={...command('Зелёный'),screen:{...screen,turnSeq:question.seq}};
      expect((await send(follow)).statusCode).toBe(202);
      const done=await work();
      expect(done.event).toMatchObject({kind:'end',status:'completed',revisionId});
      expect(turns).toBe(2);
      const result=await archive.load(scope,String(done.event.ref));
      expect(result.screen).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(jpeg);
      expect((await web.inject({url:path+'/images/'+follow.id+'/0'})).statusCode).toBe(404);
      const visible=await web.inject({url:path});
      expect(visible.body).not.toContain(jpeg);
      expect(visible.body).not.toContain('"screen"');
      expect(JSON.stringify(await journal.read(scope))).not.toContain(jpeg);
      const sketch={source:'sketch',revisionId,sha256:snapshot.artifact.hashes.b3d,turnSeq:done.seq};
      expect((await send({...command('Сверь эскиз'),screen:sketch})).statusCode).toBe(202);
    }finally{await web.close();}
  });

  it('показывает остановленную очередь после потери работника и позволяет сбросить ожидание',async()=>{
    const scope={workspaceId:'paused',itemId:randomUUID()};
    const path=url(scope.itemId);
    const web=webOnly(scope.workspaceId);
    try{
      const payload=command('Построй тумбу');
      const jobId=randomUUID();
      expect((await web.inject({method:'POST',url:path+'/messages',payload})).statusCode).toBe(202);
      await journal.append(scope,1,'start/'+jobId,{kind:'start',id:payload.id,jobId});
      const next={...command('Добавь полку'),mode:'queue'};
      expect((await web.inject({method:'POST',url:path+'/messages',payload:next})).statusCode).toBe(202);
      await journal.append(scope,3,'end/'+jobId,{kind:'end',jobId,status:'unknown'});
      const paused=(await web.inject({url:path+'?after=3'})).json();
      expect(paused).toMatchObject({active:false,paused:true,pausedJobId:jobId,events:[{kind:'end',status:'unknown'}]});
      const stop=(discardJobId:string)=>web.inject({method:'POST',url:path+'/stop',payload:{discardJobId}});
      expect((await web.inject({method:'POST',url:path+'/messages',payload:command('Из другой вкладки')})).statusCode).toBe(409);
      expect((await web.inject({method:'POST',url:path+'/stop'})).statusCode).toBe(409);
      expect((await stop(randomUUID())).statusCode).toBe(409);
      expect((await stop(jobId)).statusCode).toBe(200);
      const stopped=(await web.inject({url:path+'?after=4'})).json();
      expect(stopped.active).toBe(false);
      expect(stopped.paused).toBeUndefined();
      expect(stopped.events.at(-1)).toMatchObject({kind:'end',status:'cancelled',discardPending:true});
      const stale={...command('Позднее продолжение'),resumeJobId:jobId};
      expect((await web.inject({method:'POST',url:path+'/messages',payload:stale})).statusCode).toBe(409);
      expect((await stop(jobId)).statusCode).toBe(409);
    }finally{await web.close();}
  });

  it('проверяет приглашения на каждом запросе, закрывает выдачу прав, старый доступ и чужой контекст',async()=>{
    const team=Fastify();
    const id=randomUUID();
    const staff=['author','colleague','boss'];
    const headers=(name:string)=>({cookie:'synthetic='+name});
    const details=(name:string)=>team.inject({url:url(id),headers:headers(name)});
    const members=(name:string)=>team.inject({url:url(id)+'/access',headers:headers(name)});
    const change=(name:string,role:string|null)=>team.inject({method:'POST',url:url(id)+'/access',
      headers:headers(name),payload:{userId:'employee:colleague',role}});
    const submit=(name:string)=>team.inject({method:'POST',url:url(id)+'/messages',
      headers:headers(name),payload:command('Первая проба')});
    const invites=new Map(staff.map(s=>['employee:'+s,'invite-'+s]));
    const users=new Set(['employee:boss']);
    const mayRun=teamMayRun(pool,'team',{invites,systemAdministratorOwners:users});
    const scope={workspaceId:'team',itemId:id};
    const backend:StudioBackend={pool,privateArchive:directory,exporter,fetchImpl,
      kernel:{runtime:'vm',image:'sha256:'+'1'.repeat(64)},
      resolveProfile:()=>({provider:'sample',version:'a',protocol:'chat',baseUrl:vendor,secretRef:privateMarker,
        model:'studio-test',images:true,maxOutput:1024,contextWindow:8192,tariff:null}),
      resolver:async()=>({provider:'sample',baseUrl:vendor,apiKey:privateMarker})};
    registerApi(team,{workspaceId:'team',profiles:[profile],backend,origin:'https://studio.example/',
      team:{invites,systemAdministratorOwners:users,currentSession:async req=>{
        const value=req.headers.cookie?.split('=')[1];
        if(!value)return null;
        return {owner_key:'employee:'+value,kind:value==='demo'?'demo':'invite',invite_hash:'invite-'+value};
      }}});
    try{
      expect((await details('demo')).statusCode).toBe(401);
      expect((await team.inject({url:'/studio-api/session',headers:headers('author')})).json())
        .toEqual({userId:'employee:author',admin:false});
      expect((await submit('author')).statusCode).toBe(202);
      await vi.waitFor(async()=>expect((await details('author')).json().active).toBe(false));
      // Допустимые в программах и импорте ID должны пройти проверку формы
      // и попасть на проверку доступа к изделию, которая здесь откажет.
      const withScreen=(key:string,name:string)=>team.inject({method:'POST',url:url(key)+'/messages',
        headers:headers(name),payload:{...command('По текущему виду'),
          screen:{revisionId:randomUUID(),source:'sketch',sha256:'a'.repeat(64),turnSeq:0,
            frame:{xray:false,grid:true,dimensions:false,
              selected:{id:'b3d-path-0.1.2',sourceId:'Левая деталь {№ 1}',name:'Левая боковина'},
              hidden:['Фасад {первый}'],transparent:['модуль 3/дно'],
              motions:[{id:'Ход ящика {верхний}',open:.5}]}}}});
      const empty=randomUUID();
      expect((await withScreen(empty,'colleague')).statusCode).toBe(404);
      expect((await pool.query('SELECT 1 FROM studio_items WHERE workspace_id=$1 AND item_id=$2',
        [scope.workspaceId,empty])).rowCount).toBe(0);
      expect((await withScreen(id,'colleague')).statusCode).toBe(404);
      expect((await team.inject({url:'/studio-api/items',headers:headers('colleague')})).json().items).toHaveLength(0);
      expect((await team.inject({url:'/studio-api/items',headers:headers('boss')})).json().items).toHaveLength(1);
      for(const actor of ['author','boss','colleague']){
        expect((await members(actor)).statusCode).toBe(404);
        for(const role of ['viewer','editor',null])expect((await change(actor,role)).statusCode).toBe(404);
      }
      const historical=['team',id,'employee:colleague'];
      await pool.query('INSERT INTO studio_item_grants (workspace_id,item_id,user_id,role) VALUES ($1,$2,$3,$4)',[...historical,'editor']);
      expect((await team.inject({url:'/studio-api/items',headers:headers('colleague')})).json().items).toHaveLength(0);
      expect((await details('colleague')).statusCode).toBe(404);
      expect((await submit('colleague')).statusCode).toBe(404);
      expect((await withScreen(id,'colleague')).statusCode).toBe(404);
      expect((await team.inject({method:'POST',url:url(id)+'/stop',headers:headers('colleague')})).statusCode).toBe(404);
      expect(await mayRun(scope,'employee:colleague')).toBe(false);
      expect(await mayRun({...scope,workspaceId:'other'},'employee:boss')).toBe(false);
      expect((await submit('boss')).statusCode).toBe(202);
      await vi.waitFor(async()=>expect((await details('author')).json().active).toBe(false));
      expect((await details('author')).json().events.filter((e:{kind:string})=>e.kind==='input')).toHaveLength(2);
      const jobs=await pool.query('SELECT user_id FROM studio_usage_jobs WHERE workspace_id=$1 AND item_id=$2 ORDER BY user_id',['team',id]);
      expect(jobs.rows).toEqual([{user_id:'employee:author'},{user_id:'employee:boss'}]);
      expect((await team.inject({url:'/studio-api/expenses',headers:headers('colleague')})).statusCode).toBe(403);
      expect((await team.inject({url:'/studio-api/expenses',headers:headers('boss')})).statusCode).toBe(200);
      expect((await change('author',null)).statusCode).toBe(404);
      expect((await pool.query('SELECT role FROM studio_item_grants WHERE workspace_id=$1 AND item_id=$2 AND user_id=$3',
        historical)).rows).toEqual([{role:'editor'}]);
      invites.delete('employee:author');
      expect(await mayRun(scope,'employee:author')).toBe(false);
      expect(await mayRun(scope,'employee:boss')).toBe(true);
      expect((await team.inject({url:'/studio-api/session',headers:headers('author')})).statusCode).toBe(401);
      expect((await details('author')).statusCode).toBe(401);
      expect((await details('boss')).statusCode).toBe(200);
    }finally{await team.close();}
  });

  it('передаёт изображение без подписи, сохраняет историю, не повторяет платный ход при повторной доставке', async () => {
    const id = randomUUID();
    const picture = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#eab675' } }).png().toBuffer();
    const payload = { ...command(''), input: { images: [{ type: 'image', data: picture.toString('base64'), mimeType: 'image/png' }] } };
    const calls = fetchImpl.mock.calls.length;
    const reports = onReport.mock.calls.length;
    const send = () => fetch(origin + url(id) + '/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const results = await Promise.all([send(), send()]);
    expect(results.map(r => r.status)).toEqual([202, 202]);
    expect(await results[0].json()).toEqual({ ok: true });
    await vi.waitFor(async () => {
      const entries = await journal.read({ workspaceId, itemId: id });
      expect(entries.at(-1)?.event).toMatchObject({ kind: 'end', status: 'completed' });
      expect(onReport.mock.calls.length).toBeGreaterThan(reports);
    }, { timeout: 5000 });
    expect(fetchImpl.mock.calls.length).toBe(calls + 1);
    expect(String(fetchImpl.mock.calls.at(-1)![1]!.body)).toContain(picture.toString('base64'));
    const snapshot = await app.inject({ url: url(id) });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json()).toMatchObject({ active: false, revisions: [] });
    expect(snapshot.json().events.at(-1)).toMatchObject({ status: 'completed', answer: 'Проверил.' });
    expect(snapshot.body).not.toContain(privateMarker);
    expect(snapshot.body).not.toContain(picture.toString('base64'));
    expect(snapshot.body).not.toContain('"ref":');
    const { seq } = snapshot.json().events.at(-1);
    const follow = await app.inject({ url: url(id) + '?after=' + seq });
    expect(follow.json()).toMatchObject({ events: [], active: false });
    const photo = await app.inject({ url: url(id) + '/images/' + payload.id + '/0' });
    expect(photo.statusCode).toBe(200);
    expect(photo.headers['content-type']).toBe('image/png');
    expect(photo.rawPayload).toEqual(picture);
    const listing = await app.inject({ url: '/studio-api/items' });
    expect(listing.json().profiles).toEqual([profile]);
    expect(listing.json().items).toContainEqual(expect.objectContaining({ id, title: 'Изделие по фото' }));
    expect(listing.body).not.toContain(privateMarker);
    const changed = await app.inject({ method: 'POST', url: url(id) + '/messages', payload: { ...payload, input: { text: 'Другой текст' } } });
    expect(changed.statusCode).toBe(409);
  });

  it('передаёт причину отказа поставщика в истории без текста, идентификаторов и повторов',async()=>{
    const itemId=randomUUID(),scope={workspaceId,itemId};
    const payload=command('Сверь размеры изделия');
    const before=fetchImpl.mock.calls.length;
    fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({error:{message:privateMarker,type:privateMarker,
      code:privateMarker},url:vendor}),{status:429,headers:{'content-type':'application/json','x-request-id':privateMarker}}));
    const post=()=>app.inject({method:'POST',url:url(itemId)+'/messages',payload});
    expect((await post()).statusCode).toBe(202);
    await vi.waitFor(async()=>{
      expect((await journal.read(scope)).at(-1)?.event).toMatchObject({kind:'end',status:'failed'});
    },{timeout:5000});
    const rows=await journal.read(scope),closed=rows.at(-1)!;
    const issue={kind:'rate',httpStatus:429};
    expect(closed.event.issue).toEqual(issue);
    expect(JSON.stringify(rows)).not.toContain(privateMarker);
    expect((await post()).statusCode).toBe(202);
    expect(fetchImpl.mock.calls.length).toBe(before+1);
    const fromStart=await app.inject({url:url(itemId)});
    const tail=await app.inject({url:url(itemId)+'?after='+(closed.seq-1)});
    for(const result of [fromStart,tail]){
      expect(result.statusCode).toBe(200);
      expect(result.json().events.at(-1)).toMatchObject({kind:'end',status:'failed',issue});
      expect(result.json().active).toBe(false);
      expect(result.body).not.toContain(privateMarker);
      expect(result.body).not.toContain(vendor);
    }
    const records=await pool.query('SELECT a.status,a.amount FROM studio_usage_attempts a WHERE a.workspace_id=$1 AND a.job_id=$2',
      [workspaceId,closed.event.jobId]);
    expect(records.rows).toEqual([{status:'failed',amount:null}]);
  });

  it('отбрасывает нелегитимную диагностику, сохраняя события до обновления и неизвестный ответ',async()=>{
    const id=randomUUID(),scope={workspaceId,itemId:id};
    const unsafe=[
      {kind:'rate',httpStatus:429,message:privateMarker},
      {kind:privateMarker},{kind:'stream',httpStatus:208},{kind:'rate',httpStatus:privateMarker},
    ];
    let seq=0;
    for(const issue of [undefined,...unsafe,{kind:'network'}]){
      const jobId=randomUUID();
      seq=(await journal.append(scope,seq,'start/'+jobId,{kind:'start',id:randomUUID(),jobId})).seq;
      const status=issue?.kind==='network'?'unknown':'failed';
      seq=(await journal.append(scope,seq,'error/'+jobId,{kind:'progress',jobId,
        activity:{type:'error',message:privateMarker,delta:privateMarker,label:privateMarker}})).seq;
      seq=(await journal.append(scope,seq,'end/'+jobId,{kind:'end',jobId,status,issue,
        answer:privateMarker,questions:[{question:privateMarker}]})).seq;
    }
    const reply=await app.inject({url:url(id)});
    expect(reply.statusCode).toBe(200);
    expect(reply.body).not.toContain(privateMarker);
    expect(reply.json().events.filter((e:{kind:string})=>e.kind==='end').map((e:{issue?:object})=>e.issue))
      .toEqual([undefined,...unsafe.map(()=>undefined),{kind:'network'}]);
    expect(reply.json().paused).toBe(true);
  });

  it('исключает чужую область, отображает прежний формат сообщений и отказывает в доступе к чужим вложениям', async () => {
    const itemId = randomUUID(), foreign = randomUUID();
    const picture = await sharp({ create: { width: 4, height: 6, channels: 3, background: '#947236' } }).jpeg().toBuffer();
    const ref = await new SessionArchive(directory).save({ workspaceId, itemId }, { history: [{
      role:'user',timestamp:0,content:[{type:'text',text:'Стол с тумбой'},
        {type:'image',mimeType:'image/jpeg',data:picture.toString('base64')}],
    }] });
    const entry = { kind: 'input', id: 'old', text: 'Стол с тумбой', userId, ref };
    await journal.append({ workspaceId, itemId }, 0, 'old', entry);
    await journal.append({ workspaceId: 'other', itemId: foreign }, 0, 'old', { ...entry, text: privateMarker });
    const list = await app.inject({ url: '/studio-api/items' });
    expect(list.body).not.toContain(foreign);
    expect(list.body).not.toContain(privateMarker);
    const previous = await app.inject({ url: url(itemId) });
    expect(previous.json().events[0]).toMatchObject({
      input: { text: entry.text, images: [{index:0, mimeType:'image/jpeg'}] },
    });
    expect(previous.body).not.toContain(ref);
    expect(previous.body).not.toContain(picture.toString('base64'));
    const photo=await app.inject({url:url(itemId)+'/images/old/0'});
    expect(photo.statusCode).toBe(200);
    expect(photo.rawPayload).toEqual(picture);
    expect(previous.body).not.toContain(privateMarker);
    expect((await app.inject({ url: url(foreign) })).json()).toEqual({ events: [], active: false, revisions: [] });
    for (const suffix of ['/images/old/0', '/revisions/' + randomUUID(), '/revisions/' + randomUUID() + '/b3d']) {
      const denied = await app.inject({ url: url(foreign) + suffix });
      expect(denied.statusCode).toBe(suffix.endsWith('/b3d')?403:404);
      expect(denied.body).not.toContain(privateMarker);
    }
    expect((await app.inject({ method: 'POST', url: url(foreign) + '/stop' })).statusCode).toBe(404);
  });

  it('отказывает до отправки неверному профилю, подмене пользователя и непригодным вложениям', async () => {
    const id = randomUUID();
    const calls = fetchImpl.mock.calls.length;
    for (const change of [
      { workspaceId: 'other' }, { userId: 'admin' }, { profile: 'undisclosed' }, { input: {} },
      { input: { images: [{ type: 'image', data: 'PHN2Zy8+', mimeType: 'image/svg+xml' }] } },
      { input: { images: [{ type: 'image', data: 'PHN2Zy8+', mimeType: 'image/png' }] } },
    ]) {
      const reply = await app.inject({ method: 'POST', url: url(id) + '/messages', payload: { ...command('Тест'), ...change } });
      expect(reply.statusCode).toBeGreaterThanOrEqual(400);
      expect(reply.statusCode).toBeLessThan(500);
      expect(reply.body).not.toContain(privateMarker);
    }
    expect((await app.inject({ url: url(id) + '?after=-1' })).statusCode).toBe(400);
    expect((await app.inject({ url: url('not-an-id') })).statusCode).toBe(400);
    expect(await journal.read({ workspaceId, itemId: id })).toHaveLength(0);
    expect(fetchImpl.mock.calls.length).toBe(calls);
  });

  it('подтверждает отправку до окончания потока и отменяет работу из другой вкладки', async () => {
    const itemId=randomUUID();
    let interrupted=false;
    const slow=vi.fn<typeof fetch>(async (_url, init)=>new Promise<Response>((resolve,reject)=>{
      const timer=setTimeout(()=>resolve(mockReply()),5000);
      init?.signal?.addEventListener('abort',()=>{
        clearTimeout(timer);
        interrupted=true;
        reject(new DOMException('Запрос отменён','AbortError'));
      },{once:true});
    }));
    fetchImpl.mockImplementationOnce(slow);
    const submit=await app.inject({method:'POST',url:url(itemId)+'/messages',payload:command('Задание')});
    expect(submit.statusCode).toBe(202);
    await vi.waitFor(()=>expect(slow).toHaveBeenCalledOnce(),{timeout:4000});
    const status=await app.inject({url:url(itemId)});
    expect(status.json().active).toBe(true);
    const end=await app.inject({method:'POST',url:url(itemId)+'/stop'});
    expect(end.statusCode).toBe(200);
    await vi.waitFor(async()=>{
      const check=await app.inject({url:url(itemId)});
      expect(check.json().events.at(-1)).toMatchObject({kind:'end',status:'cancelled'});
      expect(check.json().active).toBe(false);
      expect(interrupted).toBe(true);
    },{timeout:4000});
  });

  it.skipIf(!hasB3dExporter)('показывает пересечения и примыкания в новых и архивных редакциях без служебных полей',async()=>{
    const itemId=randomUUID(),scope={workspaceId:'review',itemId};
    const scene:KernelScene={
      name:'Узел',units:'mm',modules:[{id:'m',name:'Модуль'}],
      materials:[{id:'oak',name:'Дуб',color:'#AB8060'}],
      panels:[0,80,100].map((x,i)=>({
        id:['alpha','gamma','cap'][i],moduleId:'m',name:'Плита',materialId:'oak',plane:'xy',
        min:[x,i===2?80:0,0],max:[x+100,i===2?160:80,18],edges:[],holes:[],
        contours:[[{type:'line',start:[0,0],end:[100,0]},{type:'line',start:[100,0],end:[100,80]},
          {type:'line',start:[100,80],end:[0,80]},{type:'line',start:[0,80],end:[0,0]}]],
      })),
    };
    const artifact=await deliverArtifact(scene,exporter);
    const {geometryReview:report,...legacy}=artifact;
    const expected=structuredClone(report);
    expect(expected.findings).toEqual([{kind:'overlap',partIds:['alpha','gamma'],volumeMm3:expect.closeTo(28800,1)}]);
    expect(expected.contacts?.pairs).toEqual([
      {partIds:['gamma','cap'],axis:'y',areaMm2:expect.closeTo(1440,1),gapMm:expect.closeTo(0,3)},
    ]);
    const {contacts,...previous}=report;
    // В архиве допустимы дополнительные внутренние поля. Публичный контракт от них не зависит.
    Object.assign(contacts!,{secret:privateMarker});
    Object.assign(contacts!.pairs[0],{debug:privateMarker});
    Object.assign(report,{source:privateMarker});
    Object.assign(report.findings[0],{debug:privateMarker});
    const damaged=structuredClone(report);
    damaged.contacts!.pairs[0].partIds[0]=privateMarker;
    const old=randomUUID(),middle=randomUUID(),latest=randomUUID(),bad=randomUUID(),archive=new SessionArchive(directory);
    const assessmentId=randomUUID();
    await journal.append(scope,0,'input',{kind:'input',id:'seed',userId:'employee:owner',input:{text:privateMarker}});
    for(const [seq,id,parentId,version] of [
      [1,old,null,legacy], [2,middle,old,{...legacy,geometryReview:previous}],
      [3,latest,middle,artifact], [4,bad,latest,{...legacy,geometryReview:damaged}],
    ] as const){
      const snapshot:Snapshot={id,parentId,program:{source:privateMarker,params:{}},artifact:version,
        result:{scene,status:'calculated',info:{partCount:3},proof:{
          protocol:1,runtime:'vm',image:privateMarker,inputHash:'in',sceneHash:'out',elapsedMs:1}}};
      const ref=await archive.save(scope,{history:[{role:'user',timestamp:0,content:privateMarker}],snapshot});
      await journal.append(scope,seq,'end/'+id,{kind:'end',jobId:id,status:'completed',revisionId:id,parentId,ref});
      if(id===bad){
        const outcome=await archive.save(scope,{history:[{role:'user',timestamp:0,content:privateMarker}],snapshot});
        await journal.append(scope,seq+1,'start/'+assessmentId,{kind:'start',id:'seed',jobId:assessmentId});
        await journal.append(scope,seq+2,'progress/'+assessmentId,{kind:'progress',jobId:assessmentId,
          activity:{type:'tool_end',tool:'assess_runner',id:'checked',ok:true}});
        await journal.append(scope,seq+3,'end/'+assessmentId,{kind:'end',jobId:assessmentId,revisionId:id,ref:outcome,status:'completed',parentId});
      }
    }
    const server=Fastify();
    const headers=(name:string)=>({cookie:name});
    const request=(name:string,path:string)=>server.inject({url:url(itemId)+path,headers:headers(name)});
    registerApi(server,{workspaceId:scope.workspaceId,execution:'external',profiles:[profile],
      backend:{pool,privateArchive:directory,exporter},
      team:{invites:new Map(['owner','reader','admin'].map(name=>['employee:'+name,'invite-'+name])),systemAdministratorOwners:new Set(['employee:admin']),
        currentSession:async req=>({kind:'invite',owner_key:'employee:'+req.headers.cookie,invite_hash:'invite-'+req.headers.cookie})}});
    try{
      expect((await request('reader','/revisions/'+latest)).statusCode).toBe(404);
      expect((await server.inject({method:'POST',url:url(itemId)+'/access',headers:headers('owner'),
        payload:{userId:'employee:reader',role:'viewer'}})).statusCode).toBe(404);
      expect((await request('reader','')).statusCode).toBe(404);
      const audit='/jobs/'+assessmentId+'/runners';
      expect((await request('reader',audit)).statusCode).toBe(404);
      expect((await request('owner','/jobs/'+randomUUID()+'/runners')).statusCode).toBe(404);
      const measured=await request('owner',audit);
      expect(measured.statusCode).toBe(200);
      expect(measured.json()).toEqual({revisionId:bad,receipts:[]});
      expect(measured.body).not.toContain(privateMarker);
      const invalid=await request('owner','/revisions/'+bad);
      expect(invalid.statusCode).toBe(200);
      expect(invalid.json().geometryReview).toMatchObject({
        findings:expected.findings,contacts:{coverage:'unavailable',pairs:[],unconnected:[]},
      });
      expect(invalid.body).not.toContain(privateMarker);
      for(const revision of [latest,middle,old]){
        const path='/revisions/'+revision;
        for(const who of ['owner','admin']){
          const response=await request(who,path);
          expect(response.statusCode).toBe(200);
          expect(response.json().geometryReview).toEqual(expected);
          expect(response.body).not.toContain(privateMarker);
        }
        expect((await request('reader',path)).statusCode).toBe(404);
        expect((await request('reader',path+'/b3d')).statusCode).toBe(404);
      }
    }finally{await server.close();}
  });

  it.skipIf(!hasB3dExporter).each(['сразу','после подтверждения','с повторной правкой','с двумя уточнениями'])(
    'сохраняет правку отделки с фурнитурой и следующую замену ручки — %s',async flow=>{
    const itemId=randomUUID(),scope={workspaceId,itemId},initial=randomUUID(),firstJob=randomUUID();
    const {snapshot,library}=await mountSetup({
      one:{needs:[{title:'Проверить упоры',count:2,samePanel:['two']}]},
      rail:{needs:[{title:'Проверить фиксаторы',note:'Уточнить крепление к коробу.'}]},
    });
    snapshot.id=initial;
    const seed=mountTurn(snapshot,library);
    await seed.run('assess_runner','r',rails);
    await seed.run('join_panels','j',layout);
    await seed.run('mount_hardware','m',{placements:pulls});
    const archive=new SessionArchive(directory);
    const ref=await archive.save(scope,{snapshot,history:seed.history,trial:seed.file});
    await journal.append(scope,0,'input',{kind:'input',id:'seed',userId,input:{text:'Пример'}});
    await journal.append(scope,1,'start/'+firstJob,{kind:'start',id:'seed',jobId:firstJob});
    let seq=2;
    for(const entry of seed.history){
      if(entry.role!=='toolResult')throw Error();
      await journal.append(scope,seq++,'progress/'+entry.toolCallId,{kind:'progress',jobId:firstJob,
        activity:{type:'tool_end',tool:entry.toolName,id:entry.toolCallId,ok:true}});
    }
    await journal.append(scope,seq,'end/'+firstJob,{kind:'end',jobId:firstJob,ref,revisionId:initial,
      status:'completed',parentId:null,hasAssembly:true});
    const request={name:'ask_user',arguments:{questions:[{question:'Оставить этот цвет?',options:['Да','Изменить']}]}};
    const edit={name:'finish_panels',arguments:{changes:[{panel:'face',name:'Матовая эмаль',color:'#44725D'}]}};
    const questions=flow==='сразу'?0:flow==='с двумя уточнениями'?2:1;
    const actions:Array<Pick<ToolCall,'name'|'arguments'>|null>=[
      flow==='с повторной правкой'?{name:'finish_panels',arguments:{changes:[{panel:'face',name:'Бук',color:'#E9DAB2'}]}}:edit,
      ...Array(questions).fill(request),
      ...(flow==='с повторной правкой'?[edit]:[]),null,
      {name:'mount_hardware',arguments:{placements:[{key:'A',id:'two'}]}},null,
    ];
    let n=0;
    const kernel=vi.fn(async()=>{throw Error('Неожиданный запуск');});
    function session(){
      return new DesignSession(scope,{archive,journal,library,
        provider:()=>({model:testModel,streamFn:()=>{
          const stream=new AssistantMessageEventStream();
          const action=actions[n];
          n++;
          const response:AssistantMessage={role:'assistant',api:testModel.api,model:testModel.id,provider:testModel.provider,
            timestamp:1,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...testModel.cost,total:0}},
            stopReason:action?'toolUse':'stop',content:action?[{type:'toolCall',id:'outer-'+n,...action}]:[{type:'text',text:'Завершено'}]};
          stream.push({type:'start',partial:response});
          stream.push({type:'done',reason:action?'toolUse':'stop',message:response});
          stream.end();
          return stream;
        }}),workspace:previous=>new Workspace(kernel,exporter,previous),
      });
    }
    let baseRevisionId:string=initial,baseJobId:string=firstJob;
    const paths:string[]=[];
    for(const [i,text] of ['Зелёный фасад','Замени только одну ручку'].entries()){
      const design=session();
      await design.send({...command(text),userId,mode:'now',baseRevisionId,baseJobId});
      await design.work();
      let last:Entry['event']=(await design.events()).at(-1)!;
      if(!i)for(let k=0;k<questions;k++){
        expect(last).toMatchObject({kind:'end',status:'questions'});
        expect(last).not.toHaveProperty('hasAssembly');
        expect(last).not.toHaveProperty('heldJobId');
        const hidden=origin+url(itemId)+'/jobs/'+last.jobId+'/runners';
        for(const suffix of ['','/b3d','/preview'])expect((await fetch(hidden+suffix)).status).toBe(suffix.endsWith('/b3d')?403:404);
        const resume=session();
        await resume.send({...command('Подтверждаю зелёный'),userId,mode:'now'});
        await resume.work();
        last=(await resume.events()).at(-1)!;
      }
      expect(last).toMatchObject({kind:'end',status:'completed',hasAssembly:true});
      const job=String(last.jobId),revision=String(last.revisionId);
      expect(revision).not.toBe(initial);
      if(i)expect(revision).toBe(baseRevisionId);
      const path=origin+url(itemId)+'/jobs/'+job+'/runners';
      paths.push(path);
      const info=await fetch(path);
      expect(info.status).toBe(200);
      const body=await info.json();
      expect(body.hardware).toMatchObject({runner:{drawers:1},joints:{connections:1},axes:2});
      expect(body.hardware.items[0].id).toBe(i?'two':'one');
      expect(body.installation).toMatchObject({sha256:body.hardware.sha256});
      expect(body.connections).toMatchObject({sha256:body.hardware.sha256,coverage:'checked',panels:10,linkedOwners:1});
      expect(body.connections.groups.find((g:{kind:string})=>g.kind==='slide').components)
        .toContainEqual([expect.objectContaining({sourceId:'face',holes:2})]);
      expect(body.installation.rows).toHaveLength(2);
      expect(body.installation.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({article:'H-1',count:i?1:2,needs:[{title:'Проверить упоры',count:i?2:4,candidates:i?1:0}]}),
        expect.objectContaining({article:'ED-25',count:1,needs:[{title:'Проверить фиксаторы',note:'Уточнить крепление к коробу.'}]}),
      ]));
      expect(body.panelSheet.panels).toContainEqual(expect.objectContaining({sourceId:'face',material:'Матовая эмаль'}));
      await denied(await fetch(path+'/b3d'));
      const bytes=await archivedAssembly(scope,job);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(body.hardware.sha256);
      const view=await (await fetch(path+'/preview')).json();
      expect(view.sha256).toBe(body.hardware.sha256);
      expect(view.parts).toContainEqual(expect.objectContaining({sourceId:'face',color:'#44725d'}));
      expect(view).not.toHaveProperty('installation');
      expect(view).not.toHaveProperty('connections');
      baseJobId=job;
      baseRevisionId=revision;
    }
    const original=await fetch(origin+url(itemId)+'/jobs/'+firstJob+'/runners/b3d');
    await denied(original);
    expect(await archivedAssembly(scope,firstJob)).toEqual(seed.file!.b3d);
    const earlier=await (await fetch(paths[0])).json();
    expect(earlier.hardware.items[0].id).toBe('one');
    expect(earlier.installation.rows).toContainEqual(expect.objectContaining({
      article:'H-1',count:2,needs:[{title:'Проверить упоры',count:4,candidates:0}],
    }));
    const changes=await (await fetch(origin+url(itemId)+'/revisions/'+baseRevisionId+'/compare/'+initial)).json();
    expect(changes.changed).toMatchObject([{id:'face',fields:['material']}]);
    const publicData=await (await fetch(origin+url(itemId))).text();
    expect(publicData).not.toMatch(/"receipts"|"layout"|originalSource|"placements"|"heldJobId"|"installation"|"connections"|Проверить упоры/);
    expect(kernel).not.toHaveBeenCalled();
  });

  it.skipIf(!hasB3dExporter)('сохраняет полную рабочую сборку при повторной сверке и показывает явное снятие ручек',async()=>{
    const scope={workspaceId:'repeated-assembly',itemId:randomUUID()};
    const {snapshot,library}=await mountSetup({},false,{buttonMesh:buttonTriangles()});
    const web=webOnly(scope.workspaceId),archive=new SessionArchive(directory);
    const kernel=vi.fn(async()=>snapshot.result);
    const path=url(scope.itemId),get=(suffix='')=>web.inject({url:path+suffix});
    const digest=(file:Buffer)=>createHash('sha256').update(file).digest('hex');
    type Point={seq:number;stage:string;jobId:string;revisionId:string;sha256:string;glbHash:string;buttons:number};
    const checkpoint=(p:Point)=>'/jobs/'+p.jobId+'/checkpoints/'+p.seq;
    const download=(job:string)=>'/jobs/'+job+'/runners/b3d';
    const install=(prefix:string):ToolCall[]=>[
      {type:'toolCall',id:prefix+'-r',name:'assess_runner',arguments:rails},
      {type:'toolCall',id:prefix+'-j',name:'join_panels',arguments:layout},
      {type:'toolCall',id:prefix+'-m',name:'mount_hardware',
        arguments:{placements:pulls.map(p=>({...p,angleDeg:p.angleDeg??0}))}},
    ];
    async function run(text:string,actions:ToolCall[],base?:Point){
      const response=await web.inject({method:'POST',url:path+'/messages',payload:{...command(text),
        ...(base&&{baseRevisionId:base.revisionId,baseJobId:base.jobId})}});
      expect(response.statusCode).toBe(202);
      const frames:Point[]=[];
      // Пока поставщик ещё не прислал следующую команду, сотрудник уже может открыть текущую точку.
      async function observe(action:ToolCall){
        const state=(await get()).json();
        expect(state.active).toBe(true);
        const job=state.events.filter((e:{kind:string})=>e.kind==='start').at(-1).jobId;
        const events=state.events.filter((e:{jobId?:string})=>e.jobId===job);
        expect(events).toContainEqual(expect.objectContaining({kind:'progress',
          activity:expect.objectContaining({type:'tool_end',tool:action.name,id:action.id,ok:true})}));
        const point=events.filter((e:{kind:string})=>e.kind==='checkpoint').at(-1);
        expect(point).toBeDefined();
        const working=await get(checkpoint(point));
        expect(working.statusCode).toBe(200);
        const view=working.json();
        expect(view).toMatchObject({jobId:job,revisionId:point.revisionId,stage:point.stage,checkpointSeq:point.seq,b3d:''});
        const mesh=Buffer.from(view.glb,'base64');
        const visible=new Set([...readGlbTriangles(mesh)].map(t=>t.partId));
        const buttons=view.parts.filter((p:{name:string})=>p.name==='Кнопка one');
        for(const button of buttons)expect(visible.has(button.id)).toBe(true);
        const early=await get(download(job));
        expect(early.statusCode).toBe(403);
        expect(early.headers['content-disposition']).toBeUndefined();
        frames.push({jobId:job,revisionId:point.revisionId,seq:point.seq,stage:point.stage,
          sha256:view.sha256,glbHash:digest(mesh),buttons:buttons.length});
      }
      let calls=0,failure:unknown;
      const session=new DesignSession(scope,{archive,journal,library,
        workspace:prior=>new Workspace(kernel,exporter,prior),
        provider:()=>({model:testModel,streamFn:()=>{
          const stream=new AssistantMessageEventStream();
          const i=calls++,action=actions[i];
          function emit(){
            const message:AssistantMessage={role:'assistant',api:testModel.api,model:testModel.id,provider:testModel.provider,
              timestamp:1,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...testModel.cost,total:0}},
              stopReason:action?'toolUse':'stop',content:action?[action]:[{type:'text',text:'Готово'}]};
            stream.push({type:'start',partial:message});
            stream.push({type:'done',reason:action?'toolUse':'stop',message});
            stream.end();
          }
          if(i)void observe(actions[i-1]).catch(error=>{failure??=error;}).then(emit);
          else emit();
          return stream;
        }}),
      });
      await session.work();
      if(failure)throw failure;
      expect(calls).toBe(actions.length+1);
      const last=frames.at(-1)!;
      const state=(await get()).json();
      const events=state.events.filter((e:{jobId?:string})=>e.jobId===last.jobId);
      expect(events.filter((e:{kind:string})=>e.kind==='end')).toMatchObject([
        {status:'completed',hasAssembly:true,revisionId:last.revisionId},
      ]);
      expect((await get(checkpoint(last))).statusCode).toBe(404);
      const downloadResult=await get(download(last.jobId));
      expect(downloadResult.statusCode).toBe(403);
      const file=await archivedAssembly(scope,last.jobId);
      expect(digest(file)).toBe(last.sha256);
      const display=await get('/revisions/'+last.revisionId+'/display');
      expect(display.statusCode).toBe(200);
      expect(display.json().sha256).toBe(last.sha256);
      return {frames,last,file,stages:events.filter((e:{kind:string})=>e.kind==='checkpoint').map((p:Point)=>p.stage)};
    }
    try{
      const first=await run('Собери ящик с двумя ручками',[
        {type:'toolCall',id:'start-shape',name:'build_model',arguments:{source:snapshot.program.source}},...install('initial'),
      ]);
      expect(first.stages).toEqual(['shape','runners','joints','hardware']);
      expect(first.frames.map(p=>p.buttons)).toEqual([0,0,0,2]);
      expect(new Set(first.frames.map(f=>f.sha256)).size).toBe(4);
      expect(auditBoring(first.file)).toMatchObject({coverage:'checked',matched:6,through:3});

      const repeated=await run('Перекрась фасад и перепроверь все узлы',[
        {type:'toolCall',id:'paint',name:'finish_panels',arguments:{changes:[{panel:'face',name:'Эмаль',color:'#44725D'}]}},
        ...install('repeat'),
      ],first.last);
      const [painted]=repeated.frames;
      expect(painted.stage).toBe('hardware');
      expect(painted.buttons).toBe(2);
      expect(painted.revisionId).not.toBe(first.last.revisionId);
      expect(painted.sha256).not.toBe(first.last.sha256);
      expect(repeated.frames).toEqual([painted,painted,painted,painted]);
      expect(repeated.stages).toEqual(['hardware']);
      expect(auditBoring(repeated.file)).toMatchObject({coverage:'checked',matched:6,through:3});

      const removed=await run('Сними обе ручки, сохрани направляющие и стяжку',[
        {type:'toolCall',id:'remove',name:'join_panels',arguments:{mode:'update',placements:[],omit:['hardware']}},
      ],repeated.last);
      expect(removed.stages).toEqual(['joints']);
      expect(removed.last.buttons).toBe(0);
      expect(removed.last.revisionId).toBe(painted.revisionId);
      expect(removed.last.sha256).not.toBe(painted.sha256);
      expect(auditBoring(removed.file)).toMatchObject({coverage:'checked',matched:4,through:1});
      expect((await get(download(painted.jobId))).statusCode).toBe(403);
      expect(await archivedAssembly(scope,painted.jobId)).toEqual(repeated.file);
      expect(kernel).toHaveBeenCalledOnce();
    }finally{await web.close();}
  });

  it.skipIf(!hasB3dExporter).each(['adapt','replan'])(
    'переносит монтаж при изменении ширины одним построением, проверяет продолжение %s',async flow=>{
    const scope={workspaceId:'resize',itemId:randomUUID()},owner='employee:designer';
    const {snapshot,library}=await mountSetup();
    const archive=new SessionArchive(directory);
    const initial=randomUUID(),firstJob=randomUUID();
    snapshot.id=initial;
    snapshot.program.params={width:500};
    const seed=mountTurn(snapshot,library);
    await seed.run('assess_runner','r',rails);
    await seed.run('join_panels','j',layout);
    await seed.run('mount_hardware','m',{placements:pulls});
    const original=seed.file!;
    const ref=await archive.save(scope,{snapshot,history:seed.history,trial:original});
    await journal.append(scope,0,'input',{kind:'input',id:'seed',userId:owner,input:{text:'Пример'}});
    await journal.append(scope,1,'start/'+firstJob,{kind:'start',id:'seed',jobId:firstJob});
    let seq=2;
    for(const entry of seed.history){
      if(entry.role!=='toolResult')throw Error();
      await journal.append(scope,seq++,'progress/'+entry.toolCallId,{kind:'progress',jobId:firstJob,
        activity:{type:'tool_end',tool:entry.toolName,id:entry.toolCallId,ok:true}});
    }
    await journal.append(scope,seq,'end/'+firstJob,{kind:'end',jobId:firstJob,ref,revisionId:initial,
      status:'completed',parentId:null,hasAssembly:true});

    const server=Fastify();
    registerApi(server,{workspaceId:scope.workspaceId,execution:'external',profiles:[profile],
      backend:{pool,privateArchive:directory,exporter},team:{
        invites:new Map(['designer','guest'].map(name=>['employee:'+name,'invite-'+name])),
        currentSession:async req=>({kind:'invite',owner_key:'employee:'+req.headers.cookie,invite_hash:'invite-'+req.headers.cookie}),
      }});
    const kernel=vi.fn(async(program:Snapshot['program'])=>{
      if(program.source!==snapshot.program.source||program.params.width!==600)throw Error('Изменилась программа или ширина');
      return (await section(library.runners!.templates[0],exporter,program.params.width)).result;
    });
    type Action=Extract<AssistantMessage['content'][number],{type:'toolCall'}>;
    const commands:Action[]=[
      {type:'toolCall',id:'wider',name:'build_model',arguments:{params:{width:600}}},
      {type:'toolCall',id:'paint',name:'finish_panels',arguments:{changes:[{panel:'face',name:'Зелёный',color:'#44725D'}]}},
      {type:'toolCall',id:'replace',name:'mount_hardware',arguments:{placements:[{key:'A',id:'two'}]}},
    ];
    const fileKey=(id:string)=>'/jobs/'+id+'/runners';
    const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
    function run(actions:Action[],waiting?:()=>Promise<void>){
      let calls=0;
      const design=new DesignSession(scope,{archive,journal,library,
        workspace:prior=>new Workspace(kernel,exporter,prior),
        provider:()=>({model:testModel,streamFn:()=>{
          const stream=new AssistantMessageEventStream();
          const action=actions[calls++];
          function reply(){
            const msg:AssistantMessage={role:'assistant',api:testModel.api,model:testModel.id,provider:testModel.provider,
              timestamp:1,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...testModel.cost,total:0}},
              stopReason:action?'toolUse':'stop',content:action?[action]:[{type:'text',text:'Готово'}]};
            stream.push({type:'start',partial:msg});
            stream.push({type:'done',reason:action?'toolUse':'stop',message:msg});
            stream.end();
          }
          if(!action&&waiting)void waiting().then(reply);
          else reply();
          return stream;
        }}),
      });
      return design.work().then(()=>calls);
    }
    let baseRevisionId:string=initial,baseJobId:string=firstJob;
    const files:{revision:string;job:string;bytes:Buffer}[]=[];
    try{
      const address=await server.listen({port:0,host:'127.0.0.1'})+url(scope.itemId);
      const get=(path:string,cookie='designer')=>fetch(address+path,{headers:{cookie}});
      const post=(path:string,body:object,cookie='designer')=>fetch(address+path,{method:'POST',
        headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
      const bytesFor=async(job:string)=>{
        const reply=await get(fileKey(job)+'/b3d');
        await denied(reply);
        return archivedAssembly(scope,job);
      };
      expect((await post('/access',{userId:'employee:guest',role:'viewer'})).status).toBe(404);
      expect(await bytesFor(firstJob)).toEqual(original.b3d);
      if(flow==='replan'){
        const turn=async(payload:object,actions:Action[])=>{
          expect((await post('/messages',payload)).status).toBe(202);
          await run(actions);
          return (await journal.read(scope)).at(-1)!.event;
        };
        const question=await turn({...command('Расширь проём, монтаж пересмотрим отдельно'),baseRevisionId,baseJobId},[
          {...commands[0],arguments:{params:{width:600},mounting:'replan'}},
          {type:'toolCall',id:'ask',name:'ask_user',arguments:{questions:[{question:'Оставить прежнюю фурнитуру?'}]}},
        ]);
        expect(question).toMatchObject({kind:'end',status:'questions'});
        const pending=await turn(command('Пока только покажи габарит и проверь прежние установки'),[
          {type:'toolCall',id:'parts',name:'hardware_catalog',arguments:{}},
          {type:'toolCall',id:'connections',name:'joint_catalog',arguments:{}},
        ]);
        expect(pending).toMatchObject({kind:'end',status:'completed',mountPending:true,mountPlanRef:expect.any(String)});
        const revision=String(pending.revisionId);
        expect(revision).not.toBe(initial);
        const model='/revisions/'+revision;
        const history=await (await get('')).json();
        expect(history.events.at(-1)).toMatchObject({mountPending:true,revisionId:revision});
        expect(JSON.stringify(history)).not.toMatch(/mountPlanRef|"placements"|"layout"/);
        expect(JSON.stringify(history)).not.toContain(String(pending.mountPlanRef));
        const saved=await archive.load(scope,String(pending.ref));
        expect(saved.trial).toBeUndefined();
        for(const [id,expected] of [['parts',pulls],['connections',layout.placements]] as const){
          const msg=saved.history.find(m=>m.role==='toolResult'&&m.toolCallId===id);
          if(msg?.role!=='toolResult'||msg.isError||msg.content[0]?.type!=='text')throw Error('Нет сведений по назначению '+id);
          expect(JSON.parse(msg.content[0].text).previous).toMatchObject(expected);
        }
        expect((await get(model)).status).toBe(200);
        expect((await get(model+'/display','guest')).status).toBe(404);
        expect((await get(model+'/b3d')).status).toBe(403);
        expect((await get(model+'/b3d','guest')).status).toBe(404);
        expect((await get(fileKey(String(pending.jobId))+'/b3d')).status).toBe(403);
        expect(await bytesFor(firstJob)).toEqual(original.b3d);
        expect((await (await get('/revisions/'+initial+'/display')).json()).sha256).toBe(original.sha256);
        const completed=await turn(command('Восстанови прежнюю фурнитуру и крепёж'),[
          {type:'toolCall',id:'restore-rail',name:'assess_runner',arguments:rails},
          {type:'toolCall',id:'restore-joints',name:'join_panels',arguments:{mode:'update',placements:[]}},
          {type:'toolCall',id:'restore-pulls',name:'mount_hardware',arguments:{mode:'update',placements:[]}},
        ]);
        expect(completed).toMatchObject({kind:'end',status:'completed',hasAssembly:true,revisionId:revision});
        expect(completed.mountPending).not.toBe(true);
        const job=String(completed.jobId);
        const file=await bytesFor(job);
        expect(auditBoring(file)).toMatchObject({matched:6,through:3,panels:10});
        expect((await (await get(fileKey(job))).json()).hardware).toMatchObject({sha256:sha(file),
          runner:{drawers:1},joints:{connections:1,owners:1,axes:2},items:[{key:'A',id:'one'},{key:'B',id:'one'}]});
        const result=await get(model+'/b3d');
        await denied(result);
        expect(await archivedAssembly(scope,job)).toEqual(file);
        expect((await (await get(model+'/display')).json()).sha256).toBe(sha(file));
        expect(await bytesFor(firstJob)).toEqual(original.b3d);
        expect(kernel).toHaveBeenCalledOnce();
        return;
      }
      for(const [index,text] of ['Расширь проём на 100 мм','Перекрась только фасад','Замени первую ручку'].entries()){
        const task={...command(text),baseRevisionId,baseJobId};
        expect((await post('/messages',task)).status).toBe(202);
        let release!:()=>void,ready!:()=>void;
        const gate=new Promise<void>(resolve=>{release=resolve;});
        const nextCall=new Promise<void>(resolve=>{ready=resolve;});
        const worker=run([commands[index]],()=>{ready();return gate;});
        let activeHash:string|undefined,checkpoint:string|undefined;
        try{
          if(!index){
            // Первое построение уже закончено, ответ ассистента ещё удерживается.
            await Promise.race([nextCall,worker]);
            const current=await (await get('')).json();
            expect(current.active).toBe(true);
            expect(current.revisions).toHaveLength(1);
            const point=current.events.filter((e:{kind:string})=>e.kind==='checkpoint').at(-1);
            expect(point).toMatchObject({stage:'hardware'});
            checkpoint='/jobs/'+point.jobId+'/checkpoints/'+point.seq;
            const working=await get(checkpoint);
            expect(working.status).toBe(200);
            const view=await working.json();
            expect(view).toMatchObject({stage:'hardware',b3d:'',revisionId:point.revisionId});
            activeHash=view.sha256;
            expect((await get(checkpoint,'guest')).status).toBe(404);
            expect((await get(fileKey(point.jobId)+'/b3d')).status).toBe(403);
          }
        }finally{release();await worker;}
        expect(await worker).toBe(2);
        const log=await journal.read(scope);
        const end=log.at(-1)!.event;
        expect(end).toMatchObject({kind:'end',status:'completed',hasAssembly:true});
        const job=String(end.jobId),revision=String(end.revisionId);
        if(index<2)expect(revision).not.toBe(baseRevisionId);
        else expect(revision).toBe(baseRevisionId);
        const body=await (await get(fileKey(job))).json();
        const bytes=await bytesFor(job);
        const fileHash=sha(bytes);
        if(!index){
          expect(fileHash).toBe(activeHash);
          expect((await get(checkpoint!)).status).toBe(404);
          expect(fileHash).not.toBe(original.sha256);
          expect((await (await get('')).json()).revisions).toMatchObject([{id:initial},{id:revision,parentId:initial}]);
          expect((await post('/messages',{...command('Несовместимая пара'),baseRevisionId:initial,baseJobId:job})).status).toBe(404);
          expect((await get(fileKey(job)+'/preview','guest')).status).toBe(404);
          expect((await get(fileKey(job)+'/b3d','guest')).status).toBe(404);
          const publicView=await (await get('/revisions/'+revision+'/display')).json();
          expect(publicView).toMatchObject({sha256:fileHash,b3d:''});
          expect(publicView).not.toHaveProperty('panelSheet');
        }
        const result=await archive.load(scope,String(end.ref));
        expect(result.trial).toMatchObject({revisionId:revision,sha256:fileHash,sourceSha:result.snapshot!.artifact.hashes.b3d});
        expect(result.snapshot!.program).toEqual({source:snapshot.program.source,params:{width:600}});
        expect(body).toMatchObject({revisionId:revision,hardware:{sha256:fileHash,axes:2,runner:{drawers:1},
          joints:{connections:1,owners:1,axes:2},items:[{key:'A',id:index===2?'two':'one'},{key:'B',id:'one'}]},
          boring:{coverage:'checked',matched:6}});
        expect(body.receipts[0].rows).toContainEqual({label:'Ширина короба',actualMm:588,requiredMm:588});
        if(index)expect(body.panelSheet.panels).toContainEqual(expect.objectContaining({sourceId:'face',material:'Зелёный'}));
        const audit=auditBoring(bytes);
        expect(audit).toMatchObject({matched:6,through:3,panels:10});
        // X отражён в нативном файле. Опора и её стык смещаются на 100,
        // пара ручек остаётся симметричной относительно новой середины 318.
        const marks=audit.holes.map(h=>[h.sourceId,...h.entry.map(x=>Math.round(x*100)/100),h.diameterMm]);
        expect(marks).toEqual(expect.arrayContaining([
          ['l',618,22,35,4],['l',618,22,107,4],['l',636,-9,157,6],['base',618,-9,157,4],
          ['face',390,92.5,-18,index===2?6:4],['face',246,92.5,-18,4],
        ]));
        files.push({job,revision,bytes});
        baseRevisionId=revision;
        baseJobId=job;
      }
      expect(kernel).toHaveBeenCalledOnce();
      expect(await bytesFor(firstJob)).toEqual(original.b3d);
      for(const file of files)expect(await bytesFor(file.job)).toEqual(file.bytes);
      expect(new Set(files.map(x=>sha(x.bytes))).size).toBe(3);
      expect((await (await get('')).json()).revisions).toHaveLength(3);
      expect(await (await get('')).text()).not.toMatch(/"layout"|"placements"|"ref"|"receipts"/);
    } finally {await server.close();}
  });

  it.skipIf(!hasB3dExporter)('выдаёт крепёж в сборке без направляющих только через результат подходящего хода',async()=>{
    const itemId=randomUUID(),revisionId=randomUUID(),scope={workspaceId,itemId};
    const scene:KernelScene={name:'Модуль',units:'mm',modules:[{id:'m',name:'Секция'}],
      materials:[{id:'plate',name:'Плита',color:'#AB8060'}],
      panels:[
        {id:'cover',name:'Крышка',plane:'xz',moduleId:'m',materialId:'plate',edges:[],holes:[],
          min:[0,200,0],max:[400,218,300],contours:[[
            {type:'line',start:[0,0],end:[400,0]},{type:'line',start:[400,0],end:[400,300]},
            {type:'line',start:[400,300],end:[0,300]},{type:'line',start:[0,300],end:[0,0]}]]},
        {id:'upright',name:'Боковина',plane:'yz',moduleId:'m',materialId:'plate',edges:[{contourIndex:0,segmentIndex:1,materialId:'plate',thickness:1,width:22}],holes:[],
          min:[364,0,0],max:[380,200,300],contours:[[
            {type:'line',start:[0,0],end:[200,0]},{type:'line',start:[200,0],end:[200,300]},
            {type:'line',start:[200,300],end:[0,300]},{type:'line',start:[0,300],end:[0,0]}]]},
        // Диаметр чашки 8 мм, центр на Y=190 мм. Эта планка заходит на 2 мм
        // под край обеих чашек и не участвует в соединении с крышкой.
        {id:'obstacle',name:'Планка',plane:'yz',moduleId:'m',materialId:'plate',edges:[],holes:[],
          min:[380,0,0],max:[396,188,300],contours:[[
            {type:'line',start:[0,0],end:[188,0]},{type:'line',start:[188,0],end:[188,300]},
            {type:'line',start:[188,300],end:[0,300]},{type:'line',start:[0,300],end:[0,0]}]]},
      ]};
    const artifact=await deliverArtifact(scene,exporter);
    const snapshot:Snapshot={id:revisionId,parentId:null,program:{source:privateMarker,params:{}},artifact,
      result:{scene,status:'calculated',info:{partCount:3},proof:{
        protocol:1,runtime:'vm',image:privateMarker,inputHash:'in',sceneHash:'out',elapsedMs:1}}};
    const {b3d,owners,axes}=installStudioJoints({base:artifact.b3d,kit:teachingKit(),placements:[joint]});
    const sha256=createHash('sha256').update(b3d).digest('hex');
    const callId='mount',jobId=randomUUID(),joints={owners,axes,connections:1};
    const text=JSON.stringify({...joints,sha256,runnerAxes:0,runnerCallId:null,created:true,releaseAllowed:false,revisionId});
    const ref=await new SessionArchive(directory).save(scope,{snapshot,
      trial:{joints,revisionId,sha256,callId,b3d,sourceSha:artifact.hashes.b3d},
      history:[{role:'toolResult',toolName:'join_panels',toolCallId:callId,isError:false,timestamp:1,content:[{type:'text',text}]}]});
    await journal.append(scope,0,'input',{kind:'input',id:'seed',userId,input:{text:privateMarker}});
    await journal.append(scope,1,'start/'+jobId,{kind:'start',id:'seed',jobId});
    await journal.append(scope,2,'progress/'+jobId,{kind:'progress',jobId,
      activity:{type:'tool_end',tool:'join_panels',id:callId,ok:true}});
    await journal.append(scope,3,'end/'+jobId,{kind:'end',jobId,revisionId,ref,status:'completed',parentId:null});
    const endpoint=origin+url(itemId)+'/jobs/'+jobId+'/runners';
    const receipt=await (await fetch(endpoint)).json();
    expect(receipt).toMatchObject({revisionId,joints:{...joints,sha256},boring:{matched:6,expected:6},receipts:[]});
    const [{panelSheet:plain},{panelSheet:preview}]=await Promise.all([
      fetch(origin+url(itemId)+'/revisions/'+revisionId).then(r=>r.json()),
      fetch(endpoint+'/preview').then(r=>r.json()),
    ]);
    const cut={segment:1,thicknessMm:1,widthMm:22,material:'Плита',lengthMm:300,clip:false,allowanceMm:0};
    expect(plain).toMatchObject({coverage:'checked',panels:expect.arrayContaining([
      expect.objectContaining({sourceId:'upright',catalogHoles:0,bands:[expect.objectContaining({...cut,holes:0})]}),
    ])});
    expect(receipt.panelSheet).toMatchObject({coverage:'checked',panels:expect.arrayContaining([
      expect.objectContaining({sourceId:'upright',name:'Боковина',catalogHoles:4,edgeHoles:2,
        bands:[expect.objectContaining({...cut,holes:2})]}),
      expect.objectContaining({sourceId:'cover',catalogHoles:2,material:'Плита'}),
      expect.objectContaining({sourceId:'obstacle',name:'Планка',catalogHoles:0}),
    ])});
    const side=receipt.panelSheet.panels.find((p:{sourceId:string})=>p.sourceId==='upright');
    expect(side.sizes).toMatchObject({basis:'trim-assumed',contourMm:[200,300],finishedMm:[200,300],
      coreMm:[199,300],blankMm:[199,300]});
    expect(plain.panels.find((p:{sourceId:string})=>p.sourceId==='upright').sizes).toEqual(side.sizes);
    expect(receipt.boring.banded).toBe(2);
    expect(preview).toEqual(receipt.panelSheet);
    expect(receipt.access).toMatchObject({examined:2,implicitRotation:false});
    expect(receipt.access.issues).toHaveLength(2);
    for(const entry of receipt.access.issues){
      expect(entry).toMatchObject({panel:'Боковина',matePanel:'Крышка',obstaclePanel:'Планка',
        kind:'panel',distanceMm:0,overlapMm:2,cup:{diameterMm:8,depthMm:10,axisBlocked:false}});
      expect(entry.cup.entry[1]).toBeCloseTo(190);
      expect(entry.cup.outward[0]).toBeCloseTo(-1);
      expect(Object.keys(entry).some(k=>k.toLowerCase().includes('sourceid'))).toBe(false);
    }
    expect(receipt.access).not.toHaveProperty('notes');
    expect(JSON.stringify(receipt)).not.toContain(privateMarker);
    await denied(await fetch(endpoint+'/b3d'));
    expect(await archivedAssembly(scope,jobId)).toEqual(b3d);
    await denied(await fetch(origin+url(itemId)+'/revisions/'+revisionId+'/b3d'));
    expect(await archivedRevision(scope,revisionId)).toEqual(artifact.b3d);
  });

  function buttonTriangles(){
    // Учебный треугольник вместо закрытого фрагмента из каталога предприятия.
    const tri=Buffer.alloc(253);
    tri.writeUInt32LE(1);
    tri.writeUInt32LE(1,137);
    [-4,-4,0,4,-4,0,0,4,3,...Array(4).fill([0,0,1]).flat()].forEach((v,i)=>tri.writeFloatLE(v,141+i*4));
    return tri;
  }

  async function buttonFixture(separateBody=false,pivot=false){
    const itemId=randomUUID(),revisionId=randomUUID(),scope={workspaceId:'surface-mount',itemId};
    const scene:KernelScene={
      name:'Фасад',units:'mm',modules:[{id:'m',name:'Секция'}],materials:[{id:'oak',name:'Дуб',color:'#AB8060'}],
      explicitGroupFrames:true,groups:[{id:'door',moduleId:'m',name:'Дверца',
        rotationMotion:{origin:[0,0,0],axis:[0,1,0],angleDegrees:90}}],
      panels:[{id:'leaf',moduleId:'m',name:'Фасад левый',materialId:'oak',plane:'xy',groupId:'door',
        min:[0,0,0],max:[300,450,18],edges:[],holes:[],
        contours:[[{type:'line',start:[0,0],end:[300,0]},{type:'line',start:[300,0],end:[300,450]},
          {type:'line',start:[300,450],end:[0,450]},{type:'line',start:[0,450],end:[0,0]}]]}],
    };
    if(pivot)scene.panels.push({id:'side',moduleId:'m',name:'Стойка',materialId:'oak',plane:'yz',
      min:[-3,0,20],max:[15,450,420],edges:[],holes:[],
      contours:[[{type:'line',start:[0,0],end:[450,0]},{type:'line',start:[450,0],end:[450,400]},
        {type:'line',start:[450,400],end:[0,400]},{type:'line',start:[0,400],end:[0,0]}]]});
    const artifact=await deliverArtifact(scene,exporter);
    const snapshot:Snapshot={id:revisionId,parentId:null,program:{source:privateMarker,params:{}},artifact,
      result:{scene,status:'calculated',info:{partCount:scene.panels.length},proof:{
        protocol:1,runtime:'vm',image:privateMarker,inputHash:'in',sceneHash:'out',elapsedMs:1}}};
    const tri=buttonTriangles();
    const kit=await mkdtemp(join(directory,'test-kit-'));
    const id='knob-test',article='K/44',maker='Фабрика',title='Кнопка';
    const definition:HardwareDefinition={id,maker,article,title,notes:[privateMarker],fit:{thicknessMm:18},
      parts:[{type:3001,anchor:'surface',bind:'host',targets:['host'],name:'Кнопка',origin:[0,0,0],rotation:[0,0,0,1],
        record:{Name:'Кнопка',DatumMode:1,ParamOffset:0,MinX:-4,MinY:-4,MinZ:-18,MaxX:4,MaxY:4,MaxZ:3,
          TriData:tri.toString('base64'),Edges:Buffer.alloc(4).toString('base64'),RotTriIndex:1,RotHoleIndex:1,RotEdgeIndex:0,
          Holes:[{X:0,Y:0,Z:0,DirX:0,DirY:0,DirZ:-1,Radius:2,Depth:18,DrillMode:1}]}}]};
    const hash=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
    if(separateBody)definition.parts=bodyDefinition().parts;
    const json=JSON.stringify(definition),file=id+'.json';
    const extra=pivotDefinition(),hinge=JSON.stringify({...extra,notes:[privateMarker]}),other=extra.id+'.json';
    if(pivot)await writeFile(join(kit,other),hinge,{mode:0o600});
    const index=JSON.stringify({kind:'pero-hardware',version:1,releaseAllowed:false,
      items:[{id,file,bytes:Buffer.byteLength(json),sha256:hash(json)},
        ...(pivot?[{id:extra.id,file:other,bytes:Buffer.byteLength(hinge),sha256:hash(hinge)}]:[])]});
    await writeFile(join(kit,file),json,{mode:0o600});
    await writeFile(join(kit,'index.json'),index,{mode:0o600});
    const catalog=await loadHardwareCatalog(kit,hash(index));
    const callId='install',jobId=randomUUID(),failedId=randomUUID();
    const placements=[{id,key:'pull',panel:'leaf',side:'front' as const,uMm:80,vMm:10},
      ...(pivot?[90,360].map((fromTopMm,i)=>({key:'swing'+i,id:extra.id,panel:'leaf',support:'side',edge:'left' as const,fromTopMm})):[])];
    const trial=await makeHardwareTrial(snapshot,catalog,placements,callId);
    const text=JSON.stringify({created:true,releaseAllowed:false,revisionId,sha256:trial.sha256,baseCall:null,
      count:trial.hardware.items.length,axes:trial.hardware.axes,...(pivot&&{placements})});
    const ref=await new SessionArchive(directory).save(scope,{snapshot,trial,
      history:[{role:'toolResult',toolName:'mount_hardware',toolCallId:callId,isError:false,timestamp:1,content:[{type:'text',text}]}]});
    return {itemId,revisionId,scope,snapshot,artifact,ref,trial,callId,jobId,failedId,id,maker,title,article,hash};
  }

  async function sharedButton(separateBody=false,pivot=false){
    const seed=await buttonFixture(separateBody,pivot);
    const {scope,snapshot,trial}=seed;
    const archive=new SessionArchive(directory);
    const shape=await archive.save(scope,{snapshot,history:[]});
    const mounted=await archive.save(scope,{snapshot,trial,history:[]});
    const server=Fastify();
    registerApi(server,{workspaceId:scope.workspaceId,execution:'external',profiles:[profile],
      backend:{pool,privateArchive:directory,exporter},
      team:{invites:new Map(['designer','guest','editor','outsider','admin'].map(name=>['employee:'+name,'invite-'+name])),
        systemAdministratorOwners:new Set(['employee:admin']),
        currentSession:async req=>({kind:'invite',owner_key:'employee:'+req.headers.cookie,invite_hash:'invite-'+req.headers.cookie})}});
    const address=await server.listen({port:0,host:'127.0.0.1'})+url(scope.itemId);
    const get=(path:string,cookie='designer')=>fetch(address+path,{headers:{cookie}});
    const post=(path:string,body:object,cookie='designer')=>fetch(address+path,{method:'POST',
      headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
    let seq=0;
    async function append(event:Record<string,unknown>){
      const saved=await journal.append(scope,seq,randomUUID(),event);
      seq=saved.seq;
      return seq;
    }
    await append({kind:'input',id:'seed',profile:profile.id,userId:'employee:designer',input:{text:privateMarker}});
    for (const [member,role] of [['guest','viewer'],['editor','editor']])
      await pool.query('INSERT INTO studio_item_grants (workspace_id,item_id,user_id,role) VALUES ($1,$2,$3,$4)',
        [scope.workspaceId,scope.itemId,'employee:'+member,role]);
    return {...seed,shape,mounted,append,get,post,server};
  }

  const pauseIssue={kind:'rate',httpStatus:429};
  it.skipIf(!hasB3dExporter)('без инженерного допуска GET и HEAD не выдают сохранённые B3D владельцу, администратору и локальной студии',async()=>{
    const {scope,revisionId,jobId,ref,trial,append,server,callId}=await sharedButton();
    const local=webOnly(scope.workspaceId);
    try{
      await append({kind:'start',id:'seed',jobId});
      await append(installed(jobId,'mount_hardware',callId));
      await append({kind:'end',jobId,revisionId,ref,status:'completed',parentId:null,hasAssembly:true});
      const base=url(scope.itemId);
      const archived=await new SessionArchive(directory).load(scope,ref);
      expect(archived.snapshot!.artifact.b3d.length).toBeGreaterThan(100);
      expect(archived.trial!.b3d).toEqual(trial.b3d);
      const viewed=await local.inject({url:base+'/jobs/'+jobId+'/runners/preview'});
      expect(viewed.statusCode).toBe(200);
      expect(viewed.json()).toMatchObject({sha256:trial.sha256,b3d:''});
      for(const path of ['/revisions/'+revisionId+'/b3d','/jobs/'+jobId+'/runners/b3d']){
        for(const cookie of ['designer','admin','local','guest','editor']){
          for(const method of ['GET','HEAD'] as const){
            const service=cookie==='local'?local:server;
            const response=await service.inject({method,url:base+path+'?releaseAllowed=true&sha256='+trial.sha256,headers:{cookie}});
            const authorized=!['guest','editor'].includes(cookie);
            expect(response.statusCode).toBe(authorized?403:404);
            expect(response.headers['cache-control']).toContain('no-store');
            expect(response.headers['content-disposition']).toBeUndefined();
            expect(response.headers['content-type']).not.toContain('application/octet-stream');
            if(method==='HEAD')expect(response.rawPayload.length).toBe(0);
            else if(authorized)expect(response.json().error).toContain('инженерного заключения');
          }
        }
      }
    }finally{await local.close();await server.close();}
  });
  function resumeInput(id:string,resumeJobId?:string){
    return {kind:'input',id,resumeJobId,profile:profile.id,userId:'employee:designer',
      mode:'now',join:null,input:{text:'Продолжи с сохранённой точки.'}};
  }
  function installed(jobId:string,tool:string,id:string){
    return {kind:'progress',jobId,activity:{type:'tool_end',tool,id,ok:true}};
  }

  it.skipIf(!hasB3dExporter)('пауза поставщика не открывает файл и не даёт захватить чужое изделие при продолжении',async()=>{
    const {scope,jobId,revisionId,get,post,server,append,ref,mounted,trial,callId}=await sharedButton();
    try{
      const payload={...command('Продолжи'),resumeJobId:jobId};
      const missing=randomUUID();
      expect((await server.inject({method:'POST',url:url(missing)+'/messages',headers:{cookie:'designer'},payload})).statusCode).toBe(404);
      expect((await pool.query('SELECT 1 FROM studio_items WHERE workspace_id=$1 AND item_id=$2',
        [scope.workspaceId,missing])).rowCount).toBe(0);
      await append({kind:'start',id:'seed',jobId});
      await append(installed(jobId,'mount_hardware',callId));
      const recoverySeq=await append({kind:'checkpoint',jobId,stage:'hardware',revisionId,ref:mounted});
      const end=await append({kind:'end',jobId,status:'failed',issue:pauseIssue,providerPaused:true,
        recoveryRef:ref,recoverySeq,recoveryRevisionId:revisionId,recoveryInputs:[],heldJobId:jobId});
      const state=await (await get('','admin')).json();
      expect(state.events.at(-1)).toMatchObject({kind:'end',status:'failed',providerPaused:true,recoverySeq,issue:pauseIssue});
      expect(state.revisions).toEqual([]);
      expect(JSON.stringify(state)).not.toMatch(/recoveryRef|recoveryInputs|recoveryRevisionId|heldJobId|carriedJobId|"ref"|digest/);
      expect(JSON.stringify(state)).not.toContain(ref);
      for(const actor of ['guest','editor'])expect((await get('',actor)).status).toBe(404);
      const path='/jobs/'+jobId+'/runners';
      const point='/jobs/'+jobId+'/checkpoints/'+recoverySeq;
      expect((await get(point,'guest')).status).toBe(404);
      expect(await (await get(point,'admin')).json()).toMatchObject({jobId,checkpointSeq:recoverySeq,sha256:trial.sha256,b3d:''});
      for(const suffix of [path,path+'/preview',path+'/motion',path+'/b3d',
        '/revisions/'+revisionId+'/display','/revisions/'+revisionId+'/b3d'])expect((await get(suffix)).status).toBe(suffix.endsWith('/b3d')?403:404);
      expect((await post('/messages',payload,'guest')).status).toBe(404);
      expect((await post('/messages',payload,'outsider')).status).toBe(404);
      for(const change of [{mode:'queue'},{baseRevisionId:revisionId},{baseJobId:jobId},{resumeJobId:randomUUID()}])
        expect([400,404,409]).toContain((await post('/messages',{...payload,...change})).status);
      expect((await post('/messages',payload)).status).toBe(202);
      const accepted=await (await get('?after='+end)).json();
      expect(accepted.events).toEqual([expect.objectContaining({kind:'input',id:payload.id,resumeJobId:jobId})]);
      const next=randomUUID();
      await journal.append(scope,end+1,randomUUID(),{kind:'start',jobId:next,id:payload.id});
      await journal.append(scope,end+2,randomUUID(),{kind:'end',jobId:next,revisionId,status:'completed',parentId:null,
        heldJobId:jobId,hasAssembly:true,ref});
      const published='/jobs/'+next+'/runners';
      expect((await get(path+'/b3d')).status).toBe(403);
      expect((await get(point)).status).toBe(404);
      expect((await get(published+'/b3d','guest')).status).toBe(404);
      expect((await get(published+'/b3d','outsider')).status).toBe(404);
      const result=await get(published+'/b3d','admin');
      await denied(result);
      expect(await archivedAssembly(scope,next)).toEqual(trial.b3d);
      expect(await (await get(published+'/preview')).json()).toMatchObject({sha256:trial.sha256,revisionId,jobId:next});
      expect(await (await get('/revisions/'+revisionId+'/display','admin')).json()).toMatchObject({sha256:trial.sha256,b3d:''});
    }finally{await server.close();}
  },30000);

  it.skipIf(!hasB3dExporter)('пауза поставщика сохраняет одну сборку через два отказа и вопрос без повторного монтажа',async()=>{
    const {scope,jobId,revisionId,get,server,append,ref,mounted,trial,callId}=await sharedButton();
    try{
      await append({kind:'start',id:'seed',jobId});
      await append(installed(jobId,'mount_hardware',callId));
      const recoverySeq=await append({kind:'checkpoint',jobId,stage:'hardware',revisionId,ref:mounted});
      const paused={kind:'end',status:'failed',issue:pauseIssue,providerPaused:true,recoveryRef:ref,
        recoverySeq,recoveryRevisionId:revisionId,recoveryInputs:[],heldJobId:jobId};
      await append({...paused,jobId});
      const second=randomUUID(),question=randomUUID(),final=randomUUID();
      for(const [id,resume] of [[second,jobId],[question,second],[final,undefined]]as const){
        await append(resumeInput(id,resume));
        await append({kind:'start',jobId:id,id});
        if(id===second)await append({...paused,jobId:id});
        else await append({kind:'end',jobId:id,ref,revisionId,parentId:null,heldJobId:jobId,
          ...(id===question?{status:'questions',questions:[{question:'Оставить ручку?'}]}:{status:'completed',hasAssembly:true})});
      }
      for(const hidden of [jobId,second,question])expect((await get('/jobs/'+hidden+'/runners/b3d')).status).toBe(403);
      const path='/jobs/'+final+'/runners';
      const result=await get(path);
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({revisionId,hardware:{sha256:trial.sha256},boring:{matched:1}});
      await denied(await get(path+'/b3d'));
      expect(await archivedAssembly(scope,final)).toEqual(trial.b3d);
    }finally{await server.close();}
  },30000);

  it.skipIf(!hasB3dExporter)('пауза поставщика не подтверждает чужую точку, подмену сборки или другую ветвь',async()=>{
    const {scope,revisionId,get,server,append,ref,mounted,callId,trial,snapshot}=await sharedButton();
    try{
      const altered=await new SessionArchive(directory).save(scope,{snapshot,history:[],trial:{...trial,callId:'another'}});
      for(const change of ['нет согласия','другая ветвь','иной этап','чужая точка','иная редакция','иной вызов',
        'подмена архива','неуспешная установка','новая точка','нет отказа','очередь отменена']){
        const first=randomUUID(),next=randomUUID(),other=randomUUID();
        await append(resumeInput(first));
        await append({kind:'start',id:first,jobId:first});
        const operation=installed(first,'mount_hardware',callId);
        if(change==='неуспешная установка')operation.activity.ok=false;
        await append(operation);
        const point={kind:'checkpoint',jobId:change==='чужая точка'?other:first,revisionId,
          stage:change==='иной этап'?'shape':'hardware',ref:change==='иной вызов'?altered:mounted};
        const recoverySeq=await append(point);
        if(change==='новая точка')await append({...point,ref:altered});
        await append({kind:'end',jobId:first,status:change==='нет отказа'?'unknown':'failed',issue:pauseIssue,
          providerPaused:true,recoveryRef:change==='подмена архива'?altered:ref,recoverySeq,
          recoveryRevisionId:change==='иная редакция'?other:revisionId,recoveryInputs:[],heldJobId:first});
        if(change==='очередь отменена')await append({kind:'end',jobId:first,status:'cancelled',discardPending:true});
        if(change==='другая ветвь'){
          await append(resumeInput(other,first));
          await append({kind:'start',id:other,jobId:other});
          await append({kind:'end',jobId:other,status:'cancelled'});
        }
        await append(resumeInput(next,change==='нет согласия'?undefined:first));
        await append({kind:'start',id:next,jobId:next});
        await append({kind:'end',jobId:next,ref,revisionId,status:'completed',heldJobId:first,hasAssembly:true});
        expect((await get('/jobs/'+next+'/runners/b3d')).status,change).toBe(403);
      }
    }finally{await server.close();}
  },30000);

  it.skipIf(!hasB3dExporter)('пауза поставщика позволяет добавить стяжки к направляющим из подтверждённой точки',async()=>{
    const {scope,jobId,revisionId,get,server,append}=await sharedButton();
    try{
      const {snapshot,library}=await mountSetup();
      snapshot.id=revisionId;
      const archive=new SessionArchive(directory);
      const first=mountTurn(snapshot,library);
      await first.run('assess_runner','r',rails);
      const saved=first.file!;
      const point=await archive.save(scope,{snapshot,history:[],trial:saved});
      const recoveryRef=await archive.save(scope,{snapshot,trial:saved,history:first.history});
      await append({kind:'start',id:'seed',jobId});
      await append(installed(jobId,'assess_runner','r'));
      const recoverySeq=await append({kind:'checkpoint',jobId,revisionId,ref:point,stage:'runners'});
      await append({kind:'end',jobId,status:'failed',issue:pauseIssue,providerPaused:true,
        recoveryRef,recoverySeq,recoveryRevisionId:revisionId,recoveryInputs:[],heldJobId:jobId});
      const resumed=mountTurn(snapshot,library,[...first.history],saved);
      await resumed.run('join_panels','j',layout);
      const trial=resumed.file!;
      expect(trial.sha256).not.toBe(saved.sha256);
      const ref=await archive.save(scope,{snapshot,trial,history:resumed.history});
      const next=randomUUID();
      await append(resumeInput(next,jobId));
      await append({kind:'start',id:next,jobId:next});
      await append(installed(next,'join_panels','j'));
      await append({kind:'end',jobId:next,status:'completed',revisionId,ref,hasAssembly:true,carriedJobId:jobId});
      const path='/jobs/'+next+'/runners';
      const result=await get(path);
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({revisionId,joints:{sha256:trial.sha256,runner:{drawers:1}}});
      await denied(await get(path+'/b3d'));
      expect(await archivedAssembly(scope,next)).toEqual(trial.b3d);
      expect((await get('/jobs/'+jobId+'/runners/b3d')).status).toBe(403);
    }finally{await server.close();}
  },30000);

  it.skipIf(!hasB3dExporter).each(['при выдаче','после осмотра','при дополнении карты'])(
    'возвращает крепление направляющих для исходного B3D %s',async mode=>{
      const {scope,jobId,revisionId,get,server,append}=await sharedButton();
      try{
        const legacy=mode==='после осмотра';
        const kit=await runnerSiteCatalog(await mkdtemp(join(directory,'runner-map-')));
        const partial=mode==='при дополнении карты';
        const clips=await runnerSiteCatalog(await mkdtemp(join(directory,'runner-half-')),
          {definition:kit.definition,installation:{clips:kit.installation!.clips,needs:[]}});
        const source=legacy?await runnerSiteCatalog(await mkdtemp(join(directory,'runner-old-')),
          {definition:kit.definition}):partial?clips:kit;
        const library=({hardware,runners}:typeof kit)=>({snapshot:{data:{}},hardware,runners}) as unknown as Parameters<typeof mountTurn>[1];
        const snapshot={...await section(kit.card,exporter,500,140,18),id:revisionId};
        const archive=new SessionArchive(directory);
        const issue=mountTurn(snapshot,library(source));
        const args={article:kit.card.article,action:'assemble',drawers:[kit.drawer]};
        const installed=await issue.run('assess_runner','install',args);
        expect(installed.trial).toMatchObject({created:true,runnerAxes:6});
        const trial=issue.file!;
        const sha256=createHash('sha256').update(trial.b3d).digest('hex');
        expect(trial.sha256).toBe(sha256);
        const path='/jobs/'+jobId+'/runners';
        const inspect=async(catalog=kit)=>{
          const id=randomUUID(),name='inspect_runner_mounts';
          const agent=createDesigner({workspace:new Workspace(async()=>snapshot.result,exporter,snapshot),
            priorTrial:trial,history:[...issue.history],library:library(catalog),
            provider:{model:testModel,streamFn:()=>{throw Error('Осмотр не требует обращения к ИИ.');}}});
          const tool=agent.state.tools!.find(t=>t.name===name);
          expect(tool).toBeDefined();
          const response=await tool!.execute(id,{} as never);
          const first=response.content[0];
          if(first.type!=='text')throw Error('Нет данных о креплениях.');
          const value=JSON.parse(first.text);
          expect(value).toMatchObject({sha256,releaseAllowed:false,runnerSites:{sha256,article:kit.card.article}});
          return {id,name,response,value};
        };
        const initial=legacy?undefined:(await inspect(source)).value.runnerSites;
        if(partial)expect(initial.drawers[0].rails).toHaveLength(0);
        const ref=await archive.save(scope,{snapshot,trial,history:issue.history,runnerSites:initial});
        await append({kind:'start',id:'seed',jobId,profile:profile.id});
        await append({kind:'progress',jobId,activity:{type:'tool_end',tool:'assess_runner',id:'install',ok:true}});
        await append({kind:'end',jobId,revisionId,ref,status:'completed',parentId:null,hasAssembly:true});
        async function read(){
          const r=await get(path,'admin');
          expect(r.status).toBe(200);
          const body=await r.json();
          expect(body).toMatchObject({revisionId,trial:{sha256,runnerAxes:6},boring:{matched:6}});
          return body.runnerSites;
        }
        if(legacy||partial){
          expect(await read()).toEqual(initial);
          await denied(await get(path+'/b3d'));
          expect(await archivedAssembly(scope,jobId)).toEqual(trial.b3d);
          for(const change of ['чужой хеш','подмена названия','частичный','полный']){
            const {id,name,response,value}=await inspect(change==='частичный'?clips:kit);
            const modified=change==='чужой хеш'||change==='подмена названия';
            const checkJob=randomUUID();
            if(change==='чужой хеш')value.runnerSites.sha256=snapshot.artifact.hashes.b3d;
            if(change==='подмена названия')value.runnerSites.drawers[0].name='Подмена';
            // Не подменяем служебную привязку результата, сохранённую Pi.
            const message:AssistantMessage={role:'assistant',api:testModel.api,model:testModel.id,provider:testModel.provider,
              timestamp:1,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...testModel.cost,total:0}},
              stopReason:'toolUse',content:[{type:'toolCall',id,name,arguments:{}}]};
            const saved=await archive.save(scope,{snapshot,history:[...issue.history,message,
              {role:'toolResult',toolName:name,toolCallId:id,isError:false,timestamp:2,details:response.details,
                content:modified?[{type:'text',text:JSON.stringify(value)}]:response.content}]});
            await append({kind:'input',id:checkJob,profile:profile.id,userId:'employee:designer',
              baseRevisionId:revisionId,baseJobId:jobId,input:{text:'Проверь крепления.'}});
            await append({kind:'start',jobId:checkJob,id:checkJob,profile:profile.id});
            await append({kind:'progress',jobId:checkJob,activity:{type:'tool_end',tool:name,id,ok:true}});
            await append({kind:'end',jobId:checkJob,revisionId,ref:saved,carriedJobId:jobId,parentId:null,status:'completed'});
            expect((await get('/jobs/'+checkJob+'/runners/b3d')).status).toBe(403);
            if(modified)expect(await read()).toEqual(initial);
            else expect(await read()).toEqual(value.runnerSites);
          }
        }
        const report=await read();
        expect(report).toMatchObject({sha256,article:kit.card.article,releaseAllowed:false,drawers:[{index:0}]});
        const [box]=report.drawers;
        expect(box.rails).toHaveLength(4);
        expect(box.hooks).toHaveLength(2);
        expect(box.clips).toHaveLength(4);
        for(const row of box.rails)expect(row).toMatchObject({diameterMm:3,depthMm:4,panelMm:18,markDiameterMm:6.4,matched:true});
        for(const row of box.hooks)expect(row).toMatchObject({diameterMm:6,depthMm:10,matched:true});
        for(const row of box.clips)expect(row).toMatchObject({frontMm:20,onMaterial:true});
        expect(JSON.stringify(report)).not.toMatch(/Подмена|TriData|PERO_MOUNT|ownerPart|contourPart|toolCallId|profilePart|sourceSha/u);
        expect((await get(path,'guest')).status).toBe(404);
        expect((await get(path,'outsider')).status).toBe(404);
        await denied(await get(path+'/b3d','admin'));
        expect(await archivedAssembly(scope,jobId)).toEqual(trial.b3d);
        const visible=await (await get('/revisions/'+revisionId+'/display','admin')).json();
        expect(visible.sha256).toBe(sha256);
        expect(visible).not.toHaveProperty('runnerSites');
      }finally{await server.close();}
    },30000,
  );

  it.skipIf(!hasB3dExporter)('публикует контрольный замер по фактическим координатам после повторной установки той же редакции',async()=>{
    const {scope,jobId,revisionId,get,server,append}=await sharedButton();
    try{
      const snapshot={...await bearingBlock(),id:revisionId};
      const session=mountTurn(snapshot,await bearingLibrary());
      function tool(name:string,key:string,args:ToolCall['arguments']){
        const message:AssistantMessage={role:'assistant',api:testModel.api,model:testModel.id,provider:testModel.provider,
          timestamp:1,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...testModel.cost,total:0}},
          stopReason:'toolUse',content:[{type:'toolCall',id:key,name,arguments:args}]};
        session.history.push(message);
        return session.run(name,key,args);
      }
      const coordinates=(vMm:number)=>[
        {key:'one',id:pin.id,panel:'l',side:'right',uMm:-84,vMm},
        {key:'two',id:pin.id,panel:'l',side:'right',uMm:87,vMm},
        {key:'three',id:pin.id,panel:'r',side:'left',uMm:84,vMm},
        {key:'four',id:pin.id,panel:'r',side:'left',uMm:-87,vMm},
      ];
      const keys=coordinates(0).map(p=>p.key);
      const old=await tool('mount_hardware','first-placement',{placements:coordinates(-12.5)});
      const before=await tool('plan_support','before',{panel:'deck',keys,sha256:old.sha256});
      expect(before.measured.rows[0].gapMm).toBe(1);
      const updated=await tool('mount_hardware','fixed',{mode:'update',placements:coordinates(-11.5)});
      const after=await tool('plan_support','after',{panel:'deck',keys,sha256:updated.sha256});
      expect(after.measured.rows[0].gapMm).toBe(0);
      const trial=session.file!;
      expect('hardware'in trial&&trial.bearings).toBeUndefined();
      const ref=await new SessionArchive(directory).save(scope,{snapshot,trial,history:session.history});
      await append({kind:'start',id:'seed',jobId,profile:profile.id});
      for(const row of session.history){
        if(row.role!=='toolResult')continue;
        await append({kind:'progress',jobId,activity:{type:'tool_start',tool:row.toolName,id:row.toolCallId,label:'Контроль'}});
        await append({kind:'progress',jobId,activity:{type:'tool_end',tool:row.toolName,id:row.toolCallId,ok:true}});
      }
      await append({kind:'end',jobId,revisionId,ref,status:'completed',parentId:null,hasAssembly:true});
      const path='/jobs/'+jobId+'/runners';
      const report=await get(path,'admin');
      expect(report.status).toBe(200);
      const result=await report.json();
      expect(result.hardware.sha256).toBe(updated.sha256);
      expect(result.hardware.bearings?.rows).toHaveLength(4);
      expect(result.hardware.bearings.rows.every((r:{gapMm:number})=>r.gapMm===0)).toBe(true);
      expect(JSON.stringify(result.hardware.bearings)).not.toMatch(/"key"|positionMm|sha256|toolCallId|"placements"/u);
      const measured=result.connections.groups[0].components.flat().filter((p:{bearingContacts?:number})=>p.bearingContacts);
      expect(measured).toEqual([{name:'Полка',sourceId:'deck',holes:0,bearingContacts:4}]);
      expect((await get(path,'guest')).status).toBe(404);
      await denied(await get(path+'/b3d','designer'));
      expect(await archivedAssembly(scope,jobId)).toEqual(trial.b3d);
    }finally{await server.close();}
  });

  it.skipIf(!hasB3dExporter)('сохраняет опирание после загрузки архива и не выдаёт диагностику коллеге',async()=>{
    const {scope,jobId,revisionId,get,server,append}=await sharedButton();
    try{
      const snapshot={...await bearingBlock(),id:revisionId};
      const library=await bearingLibrary();
      const session=mountTurn(snapshot,library);
      const positions=['l','r'].flatMap(panel=>['front','back'].map(edge=>({
        key:panel+'-'+edge,id:pin.id,panel,bearing:{panel:'deck',edge,offsetMm:37},
      })));
      const response=await session.run('mount_hardware','add',{placements:positions});
      const trial=session.file!;
      const ref=await new SessionArchive(directory).save(scope,{snapshot,trial,history:session.history});
      await append({kind:'start',id:'seed',jobId,profile:profile.id});
      await append({kind:'progress',jobId,activity:{type:'tool_end',tool:'mount_hardware',id:'add',ok:true}});
      await append({kind:'end',jobId,revisionId,ref,status:'completed',parentId:null,hasAssembly:true});
      const path='/jobs/'+jobId+'/runners';
      const report=await get(path,'admin');
      expect(report.status).toBe(200);
      const detail=await report.json();
      expect(detail.hardware.sha256).toBe(response.sha256);
      expect(detail.hardware.bearings.rows).toHaveLength(4);
      for(const row of detail.hardware.bearings.rows){
        expect(row).toMatchObject({panel:'Полка',gapMm:0,overlapMm:8,seated:true,shoulderClearanceMm:0});
        expect(row).not.toHaveProperty('key');
        expect(row).not.toHaveProperty('positionMm');
      }
      expect(detail.connections.groups[0].components).toHaveLength(3);
      const measured=detail.connections.groups[0].components.flat().filter((p:{bearingContacts?:number})=>p.bearingContacts);
      expect(measured).toEqual([{name:'Полка',sourceId:'deck',holes:0,bearingContacts:4}]);
      expect((await get(path,'guest')).status).toBe(404);
      const shown=await get('/revisions/'+revisionId+'/display','admin');
      expect(shown.status).toBe(200);
      const body=await shown.json();
      expect(body.sha256).toBe(trial.sha256);
      expect(body.parts).toHaveLength(7);
      expect(body).not.toHaveProperty('hardware');
      expect(body).not.toHaveProperty('bearings');
      await denied(await get(path+'/b3d','admin'));
      expect(await archivedAssembly(scope,jobId)).toEqual(trial.b3d);
    }finally{await server.close();}
  });

  it.skipIf(!hasB3dExporter)('сверяет сохранённые позиции петель и состав для сотрудника при одной модели для осмотра',async()=>{
    const {scope,append,jobId,callId,revisionId,get,server,ref,trial}=await sharedButton(true,true);
    try{
      await append({kind:'start',id:'seed',jobId,profile:profile.id});
      await append({kind:'progress',jobId,activity:{type:'tool_end',tool:'mount_hardware',id:callId,ok:true}});
      await append({kind:'end',jobId,revisionId,ref,status:'completed',parentId:null,hasAssembly:true});
      const path='/jobs/'+jobId+'/runners';
      const response=await get(path,'admin');
      expect(response.status).toBe(200);
      const detail=await response.json();
      expect(detail.hardware).toMatchObject({sha256:trial.sha256,axes:12,items:[
        {key:'pull',axes:2},...[90,360].map(fromTopMm=>({panel:'Фасад левый',axes:5,pivot:{
          support:'Стойка',edge:'left',fromTopMm,kinematicsProven:false,plateArticle:'P1'}}))]});
      expect(JSON.stringify(detail)).not.toContain(privateMarker);
      expect(detail.boring).toMatchObject({coverage:'checked',matched:12,expected:12});
      await denied(await get(path+'/b3d','admin'));
      expect(await archivedAssembly(scope,jobId)).toEqual(trial.b3d);
      expect((await get(path,'guest')).status).toBe(404);
      for(const actor of ['designer','admin']){
        const result=await get(path+'/motion',actor);
        expect(result.status).toBe(200);
        const info=await result.json();
        expect(info).toMatchObject({revisionId,sha256:trial.sha256,jobId,coverage:'partial',
          motions:[expect.objectContaining({kind:'door'})]});
        expect(info.notes.join(' ')).toMatch(/рычаг/iu);
        expect(info.notes.join(' ')).toMatch(/без.*геометр|без.*сетк/iu);
        expect(JSON.stringify(info)).not.toMatch(/TriData|PERO_MOUNT_ID|PERO_MOUNT_SPEC|sourceSha|stepLabel|program|\.b3d|fastId/iu);
        expect(JSON.stringify(info)).not.toContain(privateMarker);
      }
      expect((await get(path+'/motion','guest')).status).toBe(404);
      expect((await get(path+'/motion','outsider')).status).toBe(404);
      expect((await get('/jobs/'+randomUUID()+'/runners/motion','designer')).status).toBe(404);
      const visible=await get('/revisions/'+revisionId+'/display','admin');
      expect(visible.status).toBe(200);
      const view=await visible.json();
      expect(view.sha256).toBe(trial.sha256);
      expect(view.parts).toHaveLength(7);
      expect(view.motions).toHaveLength(1);
      expect(view.motions[0].tracks.flatMap((t:{partIds:string[]})=>t.partIds)).toHaveLength(4);
      expect(JSON.stringify(view)).not.toMatch(/plateArticle|kinematicsProven|fromTopMm|catalogParts|pivot-overlay/u);
    }finally{await server.close();}
  });

  it.skipIf(!hasB3dExporter)('сверяет толщину, отдельный вариант винта и прежнюю выдачу после смены назначения',async()=>{
    const {scope,jobId,revisionId,get,server,append}=await sharedButton();
    try{
      const snapshot=await throughPanel(16,revisionId);
      const library=await throughLibrary(directory);
      const session=mountTurn(snapshot,library);
      const before=await session.run('mount_hardware','place',{placements:throughSites});
      const old=session.file!;
      const archive=new SessionArchive(directory);
      const source=await archive.save(scope,{snapshot,trial:old,history:session.history});
      await append({kind:'start',id:'seed',jobId,profile:profile.id});
      await append({kind:'progress',jobId,activity:{type:'tool_end',tool:'mount_hardware',id:'place',ok:true}});
      await append({kind:'end',jobId,revisionId,ref:source,status:'completed',parentId:null,hasAssembly:true});
      const first='/jobs/'+jobId+'/runners';
      const selected=await session.run('mount_hardware','select',{placements:[{key:'grip',screwVariant:'m4-20'}]});
      const trial=session.file!;
      const second=randomUUID(),id=randomUUID(),ref=await archive.save(scope,{snapshot,trial,history:session.history});
      await append({kind:'input',id,profile:profile.id,userId:'employee:designer',input:{text:'Сверь винт'},baseRevisionId:revisionId,baseJobId:jobId});
      await append({kind:'start',id,jobId:second,profile:profile.id});
      await append({kind:'progress',jobId:second,activity:{type:'tool_end',tool:'mount_hardware',id:'select',ok:true}});
      await append({kind:'end',jobId:second,revisionId,ref,status:'completed',parentId:null,hasAssembly:true});
      const path='/jobs/'+second+'/runners';
      const previous=await (await get(first,'admin')).json();
      expect(previous.hardware.sha256).toBe(before.sha256);
      expect(previous.hardware.items[0].through).toMatchObject({status:'unselected',thicknessMm:16,referenceMm:18});
      const report=await (await get(path,'admin')).json();
      expect(report.hardware.sha256).toBe(selected.sha256);
      expect(report.hardware.sha256).not.toBe(previous.hardware.sha256);
      expect(report.hardware.items[0].through).toMatchObject({status:'proposed',lengthMm:20,thicknessMm:16,
        diameterMm:5,projectionMm:4,variantId:'m4-20'});
      expect(report.hardware.items[1].through.status).toBe('unselected');
      expect(report.boring).toMatchObject({coverage:'checked',matched:4,through:4});
      expect(JSON.stringify(report)).not.toMatch(/TriData|PERO_MOUNT_SPEC|М4×22/u);
      await denied(await get(path+'/b3d','designer'));
      expect(await archivedAssembly(scope,second)).toEqual(trial.b3d);
      await denied(await get(first+'/b3d','designer'));
      expect(await archivedAssembly(scope,jobId)).toEqual(old.b3d);
      expect((await get(path,'guest')).status).toBe(404);
      const shown=await (await get('/revisions/'+revisionId+'/display','admin')).json();
      expect(shown.sha256).toBe(trial.sha256);
      expect(shown).not.toHaveProperty('hardware');
      expect(shown).not.toHaveProperty('through');
    }finally{await server.close();}
  });

  it.skipIf(!hasB3dExporter)('сохраняет отдельные позиции корпуса и винтов только в отчёте выбранного B3D',async()=>{
    const {scope,append,jobId,callId,revisionId,get,server,ref,trial}=await sharedButton(true);
    try{
      await append({kind:'start',id:'seed',jobId,profile:profile.id});
      await append({kind:'progress',jobId,activity:{type:'tool_end',tool:'mount_hardware',id:callId,ok:true}});
      await append({kind:'end',jobId,revisionId,ref,status:'completed',parentId:null,hasAssembly:true});
      const path='/jobs/'+jobId+'/runners';
      const response=await get(path);
      expect(response.status).toBe(200);
      const detail=await response.json();
      expect(detail.hardware).toMatchObject({sha256:trial.sha256,axes:2,items:[{key:'pull',axes:2,
        catalogParts:[{name:'Корпус Учебный',mesh:true,count:1,axes:0},
          {name:'Винт учебный',mesh:false,count:2,axes:1}]}]});
      expect(JSON.stringify(detail)).not.toMatch(/TriData|RotEdgeIndex|"Holes"|"FastID"/u);
      expect(detail.boring).toMatchObject({coverage:'checked',matched:2,expected:2,
        summary:{coverage:'checked',through:2,face:2,edge:0,unknown:0}});
      expect(detail.connections).toMatchObject({coverage:'checked',panels:1,linkedOwners:0});
      const file=await get(path+'/b3d');
      await denied(file);
      expect(await archivedAssembly(scope,jobId)).toEqual(trial.b3d);
      expect((await get(path,'guest')).status).toBe(404);
      const publicScene=await get('/revisions/'+revisionId+'/display','admin');
      expect(publicScene.status).toBe(200);
      const data=await publicScene.json();
      expect(data.parts).toHaveLength(2);
      expect(data.sha256).toBe(trial.sha256);
      expect(data).not.toHaveProperty('hardware');
      expect(data).not.toHaveProperty('boring');
      expect(JSON.stringify(data)).not.toContain('catalogParts');
      expect(data.motions[0].tracks.flatMap((t:{partIds:string[]})=>t.partIds)).toHaveLength(2);
    }finally{await server.close();}
  });

  it.skipIf(!hasB3dExporter)('выдаёт только последнюю рабочую точку активного хода сотрудникам с правом изменения',async()=>{
    const {jobId,scope,revisionId,get,post,server,append,shape,mounted,callId,artifact,trial,ref}=await sharedButton();
    try {
      const turnSeq=await append({kind:'start',id:'seed',jobId});
      const route=(seq:number,job=jobId)=>'/jobs/'+job+'/checkpoints/'+seq;
      const first=await append({kind:'checkpoint',jobId,revisionId,stage:'shape',ref:shape});
      const list=await (await get('')).json();
      expect(list.events.at(-1)).toMatchObject({kind:'checkpoint',seq:first,stage:'shape',revisionId});
      expect(list.events.at(-1)).not.toHaveProperty('ref');
      for(const actor of ['designer','admin']){
        const response=await get(route(first),actor);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        const view=await response.json();
        expect(view).toMatchObject({jobId,revisionId,stage:'shape',checkpointSeq:first,sha256:artifact.hashes.b3d,
          b3d:'',glb:artifact.glb.toString('base64')});
        expect(view.panelBounds).toEqual({min:[0,0,0],max:[300,450,18]});
        expect(view).not.toHaveProperty('geometryReview');
        expect(view).not.toHaveProperty('panelSheet');
        expect(JSON.stringify(view)).not.toContain(privateMarker);
      }
      expect((await get(route(first),'guest')).status).toBe(404);
      expect((await get(route(first),'outsider')).status).toBe(404);
      expect((await get(route(first,randomUUID()))).status).toBe(404);
      expect((await get('/revisions/'+revisionId+'/display','guest')).status).toBe(404);
      await append({kind:'progress',jobId,activity:{type:'tool_end',tool:'mount_hardware',id:callId,ok:true}});
      const second=await append({kind:'checkpoint',jobId,revisionId,stage:'hardware',ref:mounted});
      expect((await get(route(first))).status).toBe(404);
      const response=await get(route(second),'admin');
      expect(response.status).toBe(200);
      const view=await response.json();
      expect(view).toMatchObject({jobId,revisionId,stage:'hardware',checkpointSeq:second,sha256:trial.sha256,b3d:''});
      expect(view.panelBounds).toEqual({min:[0,0,0],max:[300,450,18]});
      expect(view.bounds.min[2]).toBeCloseTo(-3,4);
      expect(view.parts).toContainEqual(expect.objectContaining({name:'Кнопка'}));
      expect(view.glb.length).toBeGreaterThan(0);
      expect(JSON.stringify(view)).not.toMatch(/"history"|"trial"|"panelSheet"|"ref"|"receipts"|"placements"|do-not-send-private-info/);
      expect((await get(route(second),'guest')).status).toBe(404);
      expect((await get('/jobs/'+jobId+'/runners/b3d')).status).toBe(403);
      const screen={source:'working',jobId,checkpointSeq:second,turnSeq,revisionId,sha256:trial.sha256};
      const send=(current:object)=>post('/messages',{...command('Оставь эту ручку'),screen:current});
      for(const invalid of [{...screen,jobId:undefined},{...screen,targetJobId:jobId},{...screen,checkpointSeq:undefined},
        {...screen,checkpointSeq:0},{...screen,source:'assembly',targetJobId:jobId},{...screen,source:'sketch',jobId:undefined}])
        expect((await send(invalid)).status).toBe(400);
      expect((await send({...screen,checkpointSeq:first,sha256:artifact.hashes.b3d})).status).toBe(409);
      expect((await send(screen)).status).toBe(202);
      await journal.append(scope,second+1,'finish',{kind:'end',jobId,revisionId,status:'completed',parentId:null,ref,hasAssembly:true});
      expect((await get(route(second))).status).toBe(404);
    } finally {await server.close();}
  });

  it.skipIf(!hasB3dExporter)('администратор видит в просмотре подтверждённую сборку редакции без закрытых данных, включая продолжение и снятие',async()=>{
    const {jobId,revisionId,get,server,append,shape,ref,callId,artifact,trial}=await sharedButton();
    const route='/revisions/'+revisionId+'/display';
    const publication=async(job:string,extra:object)=>{
      await append({kind:'start',id:'seed',jobId:job});
      if(job===jobId)await append({kind:'progress',jobId:job,activity:{type:'tool_end',tool:'mount_hardware',id:callId,ok:true}});
      await append({kind:'end',jobId:job,revisionId,ref:shape,status:'completed',parentId:null,...extra});
    };
    async function shown(){
      const response=await get(route,'admin');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      const value=await response.json();
      expect(value.b3d).toBe('');
      expect(value.panelBounds).toEqual({min:[0,0,0],max:[300,450,18]});
      expect(value.glb.length).toBeGreaterThan(0);
      expect(JSON.stringify(value)).not.toContain(jobId);
      expect(JSON.stringify(value)).not.toMatch(/"history"|"trial"|"jobId"|"ref"|"panelSheet"|"receipts"|"geometryReview"|"boring"|"events"|do-not-send-private-info/);
      return value;
    }
    try {
      await publication(randomUUID(),{});
      expect((await shown()).sha256).toBe(artifact.hashes.b3d);
      await publication(jobId,{hasAssembly:true,ref});
      expect((await get(route,'outsider')).status).toBe(404);
      const full=await shown();
      expect(full.sha256).toBe(trial.sha256);
      expect(full.bounds.min[2]).toBeCloseTo(-3,4);
      expect(full.parts).toContainEqual(expect.objectContaining({name:'Кнопка'}));
      expect(full.motions[0].tracks.flatMap((t:{partIds:string[]})=>t.partIds)).toHaveLength(2);
      for(const suffix of ['/revisions/'+revisionId,'/revisions/'+revisionId+'/display','/revisions/'+revisionId+'/thumbnail',
        '/revisions/'+revisionId+'/b3d','/jobs/'+jobId+'/runners','/jobs/'+jobId+'/runners/b3d','/jobs/'+jobId+'/runners/preview'])
        for(const actor of ['guest','editor'])expect((await get(suffix,actor)).status).toBe(404);
      await publication(randomUUID(),{assemblyCleared:true});
      expect((await shown()).sha256).toBe(artifact.hashes.b3d);
      await publication(randomUUID(),{carriedJobId:jobId});
      await publication(randomUUID(),{status:'failed',assemblyCleared:true});
      expect((await shown()).sha256).toBe(trial.sha256);
      await publication(randomUUID(),{hasAssembly:true,ref});
      expect((await get(route,'admin')).status).toBe(422);
      await publication(randomUUID(),{hasAssembly:true,ref:'f'.repeat(64)});
      const damaged=await get(route,'admin');
      expect(damaged.status).toBe(422);
      expect(await damaged.text()).not.toContain(artifact.hashes.b3d);
    } finally {await server.close();}
  });

  it.skipIf(!hasB3dExporter)('сохраняет отдельную установку кнопки в B3D без прямой выдачи',async()=>{
    const {itemId,revisionId,scope,artifact,ref,trial,callId,jobId,failedId,id,maker,title,article,hash}=await buttonFixture();
    await journal.append(scope,0,'input',{kind:'input',id:'seed',userId:'employee:designer',input:{text:privateMarker}});
    let seq=1;
    for(const job of [jobId,failedId]){
      await journal.append(scope,seq++,'start/'+job,{kind:'start',id:'seed',jobId:job});
      await journal.append(scope,seq++,'progress/'+job,{kind:'progress',jobId:job,activity:{
        type:'tool_end',tool:'mount_hardware',id:callId,ok:job===jobId}});
      await journal.append(scope,seq++,'end/'+job,{kind:'end',jobId:job,revisionId,ref,status:'completed',parentId:null});
    }
    const server=Fastify();
    registerApi(server,{workspaceId:scope.workspaceId,execution:'external',profiles:[profile],
      backend:{pool,privateArchive:directory,exporter},
      team:{invites:new Map(['designer','guest'].map(name=>['employee:'+name,'invite-'+name])),
        currentSession:async req=>({kind:'invite',owner_key:'employee:'+req.headers.cookie,invite_hash:'invite-'+req.headers.cookie})}});
    try{
      const address=await server.listen({port:0,host:'127.0.0.1'})+url(itemId);
      const get=(path:string,cookie='designer')=>fetch(address+path,{headers:{cookie}});
      const path='/jobs/'+jobId+'/runners';
      const measured=await get(path);
      expect(measured.status).toBe(200);
      const receipt=await measured.json();
      expect(receipt).toMatchObject({revisionId,receipts:[],hardware:{sha256:trial.sha256,axes:1,
        items:[{id,key:'pull',maker,article,title,panel:'Фасад левый',axes:1}]},
        boring:{coverage:'checked',expected:1,matched:1,through:1,
          summary:{coverage:'checked',expected:1,matched:1,face:1,edge:0,edgeWithBand:0,edgeWithoutBand:0,through:1,unknown:0},
          rows:[{panel:'Фасад левый',side:'face',diameterMm:4,depthMm:18,through:true}]}});
      expect(receipt).not.toHaveProperty('joints');
      expect(receipt).not.toHaveProperty('trial');
      expect(JSON.stringify(receipt)).not.toContain(privateMarker);
      expect(JSON.stringify(receipt)).not.toContain('TriData');
      const download=await get(path+'/b3d');
      await denied(download);
      const bytes=await archivedAssembly(scope,jobId);
      expect(hash(bytes)).toBe(receipt.hardware.sha256);
      const preview=await get(path+'/preview');
      expect(preview.status).toBe(200);
      expect(preview.headers.get('cache-control')).toContain('no-store');
      const mounted=await preview.json();
      expect(mounted).toMatchObject({revisionId,jobId,sha256:hash(bytes),b3d:''});
      expect(mounted.panelBounds).toEqual({min:[0,0,0],max:[300,450,18]});
      expect(mounted.bounds.min[2]).toBeCloseTo(-3,4);
      const reopened=await server.inject({method:'POST',url:'/studio-api/view/b3d',
        headers:{cookie:'designer','content-type':'application/octet-stream'},payload:bytes});
      expect(reopened.statusCode).toBe(200);
      expect(reopened.json().panelBounds).toEqual(mounted.panelBounds);
      expect(reopened.json().bounds).toEqual(mounted.bounds);
      expect(reopened.body).not.toContain(privateMarker);
      expect(mounted.panelSheet).toEqual(receipt.panelSheet);
      expect(mounted.panelSheet.panels).toMatchObject([{sourceId:'leaf',catalogHoles:1,edgeHoles:0,bands:[]}]);
      expect(mounted.glb.length).toBeGreaterThan(0);
      expect(mounted.parts.some((p:{name:string})=>p.name==='Кнопка')).toBe(true);
      expect(mounted.motions[0].tracks.flatMap((t:{partIds:string[]})=>t.partIds)).toHaveLength(2);
      expect(JSON.stringify(mounted)).not.toContain(privateMarker);
      expect((await get('/jobs/'+failedId+'/runners/preview')).status).toBe(404);
      const read=auditBoring(bytes);
      expect(read.holes).toHaveLength(1);
      expect(read.holes[0]).toMatchObject({sourceId:'leaf',entry:[70,235,0],direction:[0,0,1]});
      const {nativeMeshes,scene:opened}=importB3dWithNativeMeshes(bytes,'Фасад');
      expect(nativeMeshes).toHaveLength(1);
      expect(opened.motions?.[0].tracks.flatMap(t=>t.partIds)).toContain(nativeMeshes[0].id);
      await denied(await get('/revisions/'+revisionId+'/b3d'));
      expect(await archivedRevision(scope,revisionId)).toEqual(artifact.b3d);
      expect((await get('/jobs/'+failedId+'/runners/b3d')).status).toBe(403);
      expect((await fetch(address+'/access',{method:'POST',headers:{cookie:'designer','Content-Type':'application/json'},
        body:JSON.stringify({userId:'employee:guest',role:'viewer'})})).status).toBe(404);
      expect((await get('/revisions/'+revisionId,'guest')).status).toBe(404);
      expect(await (await get('/revisions/'+revisionId+'/display')).json()).not.toHaveProperty('panelSheet');
      for(const suffix of ['','/b3d','/preview'])expect((await get(path+suffix,'guest')).status).toBe(404);
    }finally{await server.close();}
  });

  it.skipIf(!hasB3dExporter)('сохраняет B3D с направляющими и исходник в архиве без прямой выдачи',async()=>{
    const itemId=randomUUID(),revisionId=randomUUID(),scope={workspaceId:'runner-files',itemId};
    // Учебный комплект с искусственными сетками. Для HTTP используем два настоящих, разных B3D.
    type Panel=KernelScene['panels'][number];
    const panel=(id:string,min:Panel['min'],max:Panel['max'],plane:Panel['plane']='yz',groupId?:string):Panel=>{
      const [a,b]={xy:[0,1],yz:[1,2],xz:[0,2]}[plane];
      const w=max[a]-min[a],h=max[b]-min[b];
      return {id,moduleId:'m',name:id,materialId:'oak',plane,min,max,groupId,edges:[],holes:[],
        contours:[[{type:'line',start:[0,0],end:[w,0]},{type:'line',start:[w,0],end:[w,h]},
          {type:'line',start:[w,h],end:[0,h]},{type:'line',start:[0,h],end:[0,0]}]]};
    };
    const scene:KernelScene={name:'Ящик',units:'mm',modules:[{id:'m',name:'Секция'}],
      materials:[{id:'oak',name:'Дуб',color:'#AB8060'}],explicitGroupFrames:true,
      groups:[{id:'box',name:'Ящик',moduleId:'m',linearMotion:{origin:[10,0,20],delta:[0,0,-240]}}],
      panels:[panel('left',[0,0,10],[18,500,400]),panel('right',[582,0,10],[600,500,400]),
        panel('a',[28,50,6],[42,190,286],'yz','box'),panel('b',[558,50,6],[572,190,286],'yz','box'),
        panel('rear',[42,60,272],[558,190,286],'xy','box'),panel('floor',[42,60,6],[558,72,272],'xz','box')]};
    const artifact=await deliverArtifact(scene,exporter);
    const snapshot:Snapshot={id:revisionId,parentId:null,program:{source:privateMarker,params:{}},artifact,
      result:{scene,status:'calculated',info:{partCount:scene.panels.length},proof:{
        protocol:1,runtime:'vm',image:privateMarker,inputHash:'in',sceneHash:'out',elapsedMs:1}}};
    const maker='Пример',article='Demo/300',callId='measured';
    const {b3d,meshes,runnerAxes}=installStudioRunners({...sampleFixture(),base:artifact.b3d,maker,article,
      mounts:[{motionId:'box',leftSupportId:'left',rightSupportId:'right',rearId:'rear'}]});
    const trial={maker,article,drawerKeys:['["a","b"]'],meshes,runnerAxes,sha256:createHash('sha256').update(b3d).digest('hex')};
    const dimensions={boxWidthMm:544,leftDepthMm:280,rightDepthMm:280,bottomWidthMm:516,bottomDepthMm:266,bottomMm:12,
      bottomBottomYMm:60,leftWallBottomYMm:50,rightWallBottomYMm:50,leftGapMm:10,rightGapMm:10,
      travelMm:240,facadeOffsetMm:4,rightFacadeOffsetMm:4};
    const check={index:0,parts:{leftSide:'a',rightSide:'b',bottom:'floor',rear:'rear',leftSupport:'left',rightSupport:'right'},
      report:{revisionId,maker,article,nominalMm:300,status:'candidate',drillingVerified:false,releaseAllowed:false,
        actual:{...dimensions,freeDepthMm:390},required:{...dimensions,riseMm:10,minDepthMm:310},notes:[privateMarker]}};
    const text=JSON.stringify({checks:[check],trial:{created:true,drawers:1,meshes,runnerAxes},installed:false,releaseAllowed:false});
    const ref=await new SessionArchive(directory).save(scope,{snapshot,
      trial:{...trial,revisionId,callId,b3d,sourceSha:artifact.hashes.b3d},
      history:[{role:'toolResult',toolName:'assess_runner',toolCallId:callId,isError:false,timestamp:1,content:[{type:'text',text}]}]});
    await journal.append(scope,0,'input',{kind:'input',id:'seed',userId:'employee:owner',input:{text:privateMarker}});
    const assessmentId=randomUUID(),unrelated=randomUUID(),failed=randomUUID();
    let seq=1;
    // Одинаковый архив во всех трёх ответах. Сводка и предпросмотр относятся к конкретному ходу.
    for(const jobId of [assessmentId,unrelated,failed]){
      await journal.append(scope,seq++,'start/'+jobId,{kind:'start',id:'seed',jobId});
      await journal.append(scope,seq++,'progress/'+jobId,{kind:'progress',jobId,activity:{
        type:'tool_end',tool:'assess_runner',id:jobId===unrelated?'another':callId,ok:jobId!==failed}});
      await journal.append(scope,seq++,'end/'+jobId,{kind:'end',jobId,revisionId,ref,status:'completed',parentId:null});
    }
    const server=Fastify();
    registerApi(server,{workspaceId:scope.workspaceId,execution:'external',profiles:[profile],
      backend:{pool,privateArchive:directory,exporter},
      team:{invites:new Map(['owner','reader'].map(name=>['employee:'+name,'invite-'+name])),
        currentSession:async req=>({kind:'invite',owner_key:'employee:'+req.headers.cookie,invite_hash:'invite-'+req.headers.cookie})}});
    try{
      const address=await server.listen({port:0,host:'127.0.0.1'})+url(itemId);
      const get=(path:string,cookie='owner')=>fetch(address+path,{headers:{cookie}});
      const audit=(id:string)=>'/jobs/'+id+'/runners';
      const path=audit(assessmentId);
      const measured=await get(path);
      expect(measured.status).toBe(200);
      const data=await measured.json();
      expect(data.receipts).toMatchObject([{article,maker,drawerKey:trial.drawerKeys[0],status:'candidate'}]);
      expect(data.trial).toEqual(trial);
      expect(data.boring).toMatchObject({expected:6,matched:6,coverage:'checked',through:0,banded:0});
      expect(data.boring.rows).toHaveLength(6);
      expect(data.boring.rows.map((r:{panel:string})=>r.panel).sort()).toEqual(['left','left','rear','rear','right','right']);
      expect(data.boring.rows[0]).toMatchObject({diameterMm:4,depthMm:5,through:false});
      expect(data.boring.rows[0]).not.toHaveProperty('fastId');
      expect(data.revisionId).toBe(revisionId);
      expect(JSON.stringify(data)).not.toContain(privateMarker);
      const download=await get(path+'/b3d');
      await denied(download);
      expect(await archivedAssembly(scope,assessmentId)).toEqual(b3d);
      const initial=await get('/revisions/'+revisionId+'/b3d');
      await denied(initial);
      expect(await archivedRevision(scope,revisionId)).toEqual(artifact.b3d);
      for(const id of [failed,unrelated])expect((await get(audit(id)+'/b3d')).status).toBe(403);
      expect((await fetch(address+'/access',{method:'POST',headers:{cookie:'owner','Content-Type':'application/json'},
        body:JSON.stringify({userId:'employee:reader',role:'viewer'})})).status).toBe(404);
      for(const suffix of ['', '/b3d'])expect((await get(path+suffix,'reader')).status).toBe(404);
    }finally{await server.close();}
  });

  it.skipIf(!hasB3dExporter)('разводит 3D и нативное скачивание, передаёт стабильный ID детали, исключает чужое изделие', async () => {
    const itemId=randomUUID(), revisionId=randomUUID(), scope={workspaceId,itemId};
    const scene:KernelScene={
      name:'Фасад',units:'mm',modules:[{id:'m',name:'Корпус'}],materials:[{id:'oak',name:'Дуб',color:'#AB8060'}],
      panels:[{id:'face',moduleId:'m',name:'Дверца',materialId:'oak',plane:'xy',
        min:[0,0,0],max:[300,450,18],edges:[],holes:[],
        contours:[[{type:'line',start:[0,0],end:[300,0]},{type:'line',start:[300,0],end:[300,450]},
          {type:'line',start:[300,450],end:[0,450]},{type:'line',start:[0,450],end:[0,0]}]],
        groupId:'hinge'}],
      explicitGroupFrames:true,groups:[{id:'hinge',moduleId:'m',name:'Петля',
        rotationMotion:{origin:[0,0,0],axis:[0,1,0],angleDegrees:90}}],
    };
    const artifact=await deliverArtifact(scene,exporter);
    const snapshot:Snapshot={id:revisionId,parentId:null,program:{source:privateMarker,params:{}},
      result:{scene,status:'calculated',info:{partCount:1},proof:{
        protocol:1,runtime:'vm',image:privateMarker,inputHash:'in',sceneHash:'out',elapsedMs:1}},artifact};
    const ref=await new SessionArchive(directory).save(scope,{history:[],snapshot});
    await journal.append(scope,0,'input',{kind:'input',id:'earlier',input:{text:'Модель'},ref});
    await journal.append(scope,1,'start',{kind:'start',id:'earlier',jobId:'first'});
    await journal.append(scope,2,'end',{kind:'end',jobId:'first',revisionId,ref,status:'completed',parentId:null});
    const path=url(itemId)+'/revisions/'+revisionId;
    const result=await app.inject({url:path});
    expect(result.statusCode).toBe(200);
    expect(result.body).not.toContain(privateMarker);
    expect(result.body).not.toContain(ref);
    expect(result.body).not.toContain(artifact.b3d.toString('base64'));
    expect(result.json().panelBounds).toEqual({min:[0,0,0],max:[300,450,18]});
    expect(result.json()).toMatchObject({
      title:'Фасад',glb:artifact.glb.toString('base64'),b3d:'',
      geometryReview:{coverage:'checked',examined:0,notes:[],findings:[],
        motion:{motions:[{id:result.json().motions[0].id,kind:'door'}],findings:[]}},
      parts:[{sourceId:'face',name:'Дверца',material:'Дуб'}],
      motions:[{kind:'door',tracks:[{type:'hinge',partIds:[result.json().parts[0].id]}]}],
    });
    const native=await app.inject({url:path+'/b3d'});
    expect(native.statusCode).toBe(403);
    expect(await archivedRevision(scope,revisionId)).toEqual(artifact.b3d);
    const web=webOnly(workspaceId);
    try{
      expect((await web.inject({url:path})).json()).toEqual(result.json());
      expect((await web.inject({url:path+'/b3d'})).statusCode).toBe(403);
    }finally{await web.close();}
    expect(native.headers['content-disposition']).toBeUndefined();
    const other=url(randomUUID());
    expect((await app.inject({url:other+'/revisions/'+revisionId})).statusCode).toBe(404);
    expect((await app.inject({url:other+'/revisions/'+revisionId+'/b3d'})).statusCode).toBe(403);
    const changed=structuredClone(scene);
    changed.materials[0].color='#194E3D';
    const newId=randomUUID();
    const altered={...snapshot,id:newId,parentId:revisionId,artifact:await deliverArtifact(changed,exporter),
      result:{...snapshot.result,scene:changed}};
    const nextRef=await new SessionArchive(directory).save(scope,{history:[],snapshot:altered});
    await journal.append(scope,3,'second',{kind:'end',jobId:'second',revisionId:newId,ref:nextRef,status:'completed',parentId:revisionId});
    const delta=await app.inject({url:url(itemId)+'/revisions/'+newId+'/compare/'+revisionId});
    expect(delta.statusCode).toBe(200);
    expect(delta.json()).toEqual({added:[],removed:[],unchanged:0,changed:[
      {id:'face',name:'Дверца',previousName:'Дверца',fields:['material']}]});
    expect((await app.inject({url:other+'/revisions/'+newId+'/compare/'+revisionId})).statusCode).toBe(404);
    expect((await app.inject({url:url(itemId)+'/revisions/'+newId+'/compare/'+randomUUID()})).statusCode).toBe(404);
    const submit={...command('Отделка'),input:{notes:[{revisionId,partId:'face',text:'Зелёный'}]}};
    expect((await app.inject({method:'POST',url:other+'/messages',payload:submit})).statusCode).toBe(404);
    expect((await app.inject({method:'POST',url:url(itemId)+'/messages',payload:submit})).statusCode).toBe(202);
    await vi.waitFor(async()=>{
      const status=await app.inject({url:url(itemId)});
      expect(status.json().active).toBe(false);
      expect(String(fetchImpl.mock.calls.at(-1)![1]!.body)).toContain('Зелёный');
      expect(String(fetchImpl.mock.calls.at(-1)![1]!.body)).toContain('face');
    },{timeout:5000});
  });
});
