import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import { unzipSync } from 'fflate';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, designWebFurniture, materialOptions, PREVIEW_VERSION, revisionReferenceImages, webSpecSchema,
  type DimensionReviewDraft, type WebTurnInput, type WebTurnResult } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { ActivityFeed, type ActivitySnapshot } from '../../apps/api/src/web/activity.js';
import { archivedPreviewTextures } from '../../apps/api/src/web/bazis-package.js';
import { digest, WebStore } from '../../apps/api/src/web/storage.js';
import { LEGACY_GLM_MODEL, type Job, type WebModelChoice } from '../../apps/api/src/web/types.js';

// Set BAZIS_WEB_TEST_DATABASE_URL to a PostgreSQL login with CREATE SCHEMA rights.
// Each run applies the web migrations in a fresh schema that it owns.
const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN7kAAAAASUVORK5CYII=';
const aliceInvite = 'control-invite-one';
const bobInvite = 'control-invite-two';
const glm: WebModelChoice = {
  ...LEGACY_GLM_MODEL, provider: 'opencode-go', free: false, vision: true, available: true,
};
const textModel: WebModelChoice = {
  id: 'opencode/control-text-free', name: 'Проверочный Free', provider: 'opencode', free: true, vision: false, available: true,
};
const unavailable: WebModelChoice = {
  ...textModel, id: 'opencode/control-offline', available: false, reason: 'Провайдер приостановил модель.',
};
const limitedVision: WebModelChoice = {
  ...glm, id: 'opencode/control-limited-vision', provider: 'opencode', free: true,
  available: false, reason: 'Достигнут лимит.', chat: true,
};
const specializedVision: WebModelChoice = {
  ...limitedVision, id: 'opencode/control-specialized-vision', chat: false,
};
const allModels = [glm, textModel, unavailable, limitedVision, specializedVision];
const original = webSpecSchema.parse({
  version: 1, name: 'Контрольный шкаф',
  modules: [{ id: 'cabinet', name: 'Шкаф', width: 600, height: 720, depth: 400, shelves: 1 }],
});
const consoleSpec=webSpecSchema.parse({version:1,name:'Подвесная консоль',modules:[{
  id:'console',name:'Тумба',y:800,width:1100,height:240,depth:350,drawers:2,drawerLayout:'side-by-side',partitions:1,
  topStyle:'cover-fronts',back:true,hanging:{family:'camar'},
  drawerBox:{materialId:'board-plain-white-15',bottomMaterialId:'board-plain-white-15',runner:{family:'blum-movento',nominalLength:300,article:'760H3000S'}},
  frontHandle:{length:188,centers:160,projection:24,barDiameter:10,postDiameter:8,section:'rectangular',materialId:'metal-brass'},
  frontMilling:{count:3,inset:27,spacing:26,cornerRadius:0,face:'min',profile:[[-4,0],[0,3],[4,0]]},
}]});

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type LiveFrame =
  | { event: 'activity'; data: ActivitySnapshot }
  | { event: 'done'; data: { turnId: string } };

async function openActivity(address: string, cookie: string) {
  const controller = new AbortController();
  const response = await fetch(address, {
    headers: { cookie },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7_000)]),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    close: () => controller.abort(),
    async read(): Promise<LiveFrame | null> {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const [event, data] = buffer.slice(0, end).split('\n');
          buffer = buffer.slice(end + 2);
          if (event === 'event: activity') return { event: 'activity', data: JSON.parse(data.slice(6)) };
          if (event === 'event: done') return { event: 'done', data: JSON.parse(data.slice(6)) };
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
  };
}

function activityFrame(frame: LiveFrame | null): ActivitySnapshot {
  if (frame?.event !== 'activity') throw new Error('Ожидался снимок активного хода.');
  return frame.data;
}

describe.skipIf(!connectionString)('веб-проекты и публикация редакций', () => {
  const schema = `web_api_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let alice: string;
  let bob: string;
  let seenImage: string | undefined;
  let seenModel: string | undefined;
  let seenRevision: string | undefined;
  let catalogModels = allModels;
  let plannerCalls = 0;
  let exporterVersion = 'first';
  let exports = 0;
  let rateLoads = 0;
  let publishedRates: NonNullable<Parameters<typeof compileWebModel>[1]> | undefined;
  let controlledPlan: ((input: WebTurnInput) => Promise<WebTurnResult>) | undefined;
  let eventOrigin: string;

  async function start(version = 1) {
    const sample = version === 1 ? original : {
      ...original,
      modules: original.modules.map((module) => ({ ...module, width: 800 })),
    };
    app = await buildApp({
      cfg: {
        postgres: { host: '', port: 0, database: '', user: '', password: '' },
        apiHost: '127.0.0.1', apiPort: 0, masterKey: 'integration',
        opencodeUrl: '', publicApiUrl: 'http://localhost',
      },
      pool,
      web: {
        demoEnabled: true, demoRecipeVersion: version, staticRoot: 'apps/web/dist', secureCookies: false,
        invites: new Map([['employee:alice', digest(aliceInvite)], ['employee:bob', digest(bobInvite)],
          ['employee:acceptance', digest('release-gate-fixture')]]),
        systemAdministratorOwners: new Set(['employee:alice', 'employee:bob', 'employee:acceptance']),
        runtime: {
          demo: () => sample,
          compile: (spec, usePublishedRates) => {
            if (usePublishedRates) rateLoads++;
            return compileWebModel(spec, usePublishedRates ? publishedRates : undefined);
          },
          materials: materialOptions,
          changeMaterial: changeWebMaterial,
          listModels: async () => ({ defaultId: glm.id, models: catalogModels }),
          plan: async (input) => {
            const { text, images, current, modelId } = input;
            plannerCalls++;
            seenImage = images[0]?.data;
            seenModel = modelId;
            seenRevision = current?.name;
            if (controlledPlan) return controlledPlan(input);
            const base = current ?? original;
            return { kind: 'propose', text: 'Собрано', spec: { ...base, name: text } };
          },
          exportB3d: async (scene) => {
            exports++;
            if (scene.name === 'Проверка отката') throw new Error(aliceInvite + image);
            const checksum = createHash('sha256').update(exporterVersion).update(JSON.stringify(scene)).digest();
            return Buffer.concat([Buffer.from('BZ85'), checksum]);
          },
        },
      },
    });
    await app.ready();
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},pg_catalog` });
    for (const name of ['004_web_projects.sql', '005_shared_web_demo.sql', '006_web_viewer_cache.sql', '007_web_model_receipts.sql', '008_web_release_gate.sql', '009_web_receipt_telemetry.sql', '010_web_dimension_reviews.sql', '011_web_turn_checkpoints.sql', '012_web_receipt_diagnostics.sql', '025_web_organizations.sql', '026_web_assemblers.sql']) {
      await pool.query(await readFile(new URL(`../../packages/storage/migrations/${name}`, import.meta.url), 'utf8'));
    }
    await start();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  const url = (id: string) => `/api/web/projects/${id}`;
  const send = (
    method: 'GET' | 'POST' | 'DELETE', path: string, cookie?: string, payload?: object | Buffer,
    headers: Record<string, string> = {},
  ) => app.inject({ method, url: path, payload, headers: { ...headers, ...(cookie ? { cookie } : {}) } });

  async function waitProject(cookie: string, id: string, status: string) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const response = await send('GET', url(id), cookie);
      expect(response.statusCode).toBe(200);
      const { project } = response.json();
      if (project.status === status) return project;
      if (project.status === 'error') throw new Error(project.error);
      await pause(25);
    }
    throw new Error(`Состояние ${status} не достигнуто.`);
  }

  function sessionCookie(header: string | string[] | undefined) {
    expect(typeof header).toBe('string');
    return String(header).split(';')[0];
  }

  it('сохраняет архив при последовательной правке глубины и ручек, возобновляет отложенные пункты',async()=>{
    const cookie=sessionCookie((await send('POST','/api/web/session',undefined,{token:aliceInvite})).headers['set-cookie']);
    const created=await send('POST','/api/web/projects',cookie,{name:'Служебная консоль'});
    const {id}=created.json().project;
    const spec=consoleSpec;
    const seen: WebTurnInput[]=[];
    controlledPlan=async input=>{
      seen.push(input);
      if(!input.current)return {kind:'propose',spec,text:'Собрана служебная редакция.'};
      expect(input.previousScene).toBeDefined();
      return designWebFurniture(input);
    };
    async function message(text:string,status:string) {
      const response=await send('POST',url(id)+'/messages',cookie,{text},{'idempotency-key':randomUUID()});
      expect(response.statusCode).toBe(202);
      const result=await waitProject(cookie,id,status);
      return {result,turnId:response.json().turn.id};
    }
    try{
      const {result:initial}=await message('Собери служебную тумбу.','ready');
      const old=initial.revisions[0], b3d=(await send('GET',old.bazis.url,cookie)).rawPayload;
      const {result:deep,turnId:depthId}=await message('Сделай тумбу глубиной 400 мм','ready');
      const {result:black,turnId:handleId}=await message('Поменяй цвет ручек на чёрный','ready');
      expect(deep.revisions[0].scene.bounds.max[2]).toBeCloseTo(402.5);
      expect(black.revisions).toHaveLength(3);
      expect(black.revisions[0].scene.panels).toEqual(deep.revisions[0].scene.panels);
      expect(black.revisions[0].scene.motions).toEqual(deep.revisions[0].scene.motions);
      const handles=black.revisions[0].scene.solids.filter((part:{role:string})=>part.role==='handle');
      expect(handles).toHaveLength(6);
      expect(handles.every((part:{materialId:string})=>black.revisions[0].scene.materials.some(
        (material:{id:string;color:string;baseMaterialId?:string})=>material.id===part.materialId&&material.color==='#000000'&&material.baseMaterialId==='metal-brass'))).toBe(true);
      for(const turnId of [depthId,handleId]){
        const receipt=await send('GET',url(id)+'/turns/'+turnId+'/receipt',cookie);
        expect(receipt.json()).toMatchObject({status:'ready',execution:'local-parameters',calls:[]});
      }
      expect(seen.map(input=>input.text)).toEqual(['Собери служебную тумбу.']);
      expect((await send('GET',old.bazis.url,cookie)).rawPayload.equals(b3d)).toBe(true);

      const {result:already}=await message('Поменяй цвет ручек на чёрный','answered');
      expect(already.revisions).toHaveLength(3);
      const {result:pending}=await message('1. Сделай тумбу глубже.\n2. Сделай ручки длиннее.','clarify');
      expect(pending.revisions).toHaveLength(3);
      expect(pending.messages.at(-1).dimensionPrompt).toEqual({missing:['depth','handleLength'],canEstimate:false});
      const {result:one}=await message('Глубина 420 мм','clarify');
      expect(one.revisions).toHaveLength(3);
      expect(one.messages.at(-1).dimensionPrompt).toEqual({missing:['handleLength'],canEstimate:false});
      const {result:complete,turnId}=await message('220 мм','ready');
      expect(complete.revisions).toHaveLength(4);
      expect(complete.messages.at(-1).text).toMatch(/1\. Глубина корпуса с фасадом — 420 мм\.\n2\. Длина ручек — 220 мм\./u);
      expect((await send('GET',url(id)+'/turns/'+turnId+'/receipt',cookie)).json()).toMatchObject({execution:'local-parameters',calls:[]});
      expect((await send('GET',old.bazis.url,cookie)).rawPayload.equals(b3d)).toBe(true);
    }finally{controlledPlan=undefined;}
  });

  it('возвращает разметку и фото текущей редакции для обычного подтверждения отложенной правки полотен',async()=>{
    const cookie=sessionCookie((await send('POST','/api/web/session',undefined,{token:aliceInvite})).headers['set-cookie']);
    const created=await send('POST','/api/web/projects',cookie,{name:'Проверка согласования полотен'});
    expect(created.statusCode).toBe(201);
    const {id}=created.json().project;
    const outline:NonNullable<WebTurnInput['caseworkSource']>={brief:'Два закреплённых полотна',layout:{visualImage:1,
      sources:[{image:1,role:'appearance'}],accessories:[],blocks:[{id:'cabinet',kind:'cabinet',bbox:[0,0,1000,1000],
        faces:[{kind:'fixed',bbox:[0,0,500,1000]},{kind:'fixed',bbox:[500,0,1000,1000]}]}]}};
    const request='Исправь ручки по фото.';
    const questions=[{question:'Сделать полотна дверцами?',options:[
      {label:'Да',description:'Добавить открывание.'},{label:'Нет',description:'Оставить полотна неподвижными.'}]}];
    const pending:NonNullable<WebTurnInput['pendingEdit']>={request,missing:[],caseworkDoorPair:[
      {bbox:[0,0,500,1000],pull:[480,430,495,960]},{bbox:[500,0,1000,1000],pull:[505,430,520,960]},
    ]};
    let resumed=false;
    controlledPlan=async input=>{
      if(!input.current)return {kind:'propose',spec:original,caseworkSource:outline,text:'Сохранена исходная разметка.'};
      if(input.text===request)return {kind:'clarify',execution:'local-parameters',pendingEdit:pending,text:'Сделать полотна дверцами?',questions};
      expect(input.text).toBe('Да.');
      expect(input.history.at(-1)?.text).toContain('Добавить открывание.');
      expect(input.pendingEdit).toEqual(pending);
      expect(input.caseworkSource).toEqual(outline);
      expect(input.images).toHaveLength(1);
      expect(input.images[0]).toMatchObject({name:'pair.png',source:'project',data:image});
      resumed=true;
      return {kind:'propose',execution:'local-parameters',text:'Согласованная правка применена.',spec:{...original,name:'После подтверждения'}};
    };
    try{
      const form=new FormData();form.append('text','Сохранить исходник');
      form.append('images',new Blob([Buffer.from(image,'base64')],{type:'image/png'}),'pair.png');
      const upload=new Request('http://localhost',{method:'POST',body:form});
      expect((await send('POST',url(id)+'/messages',cookie,Buffer.from(await upload.arrayBuffer()),
        {'idempotency-key':randomUUID(),'content-type':upload.headers.get('content-type')!})).statusCode).toBe(202);
      const first=await waitProject(cookie,id,'ready');
      expect((await send('POST',url(id)+'/messages',cookie,{text:request},{'idempotency-key':randomUUID()})).statusCode).toBe(202);
      const asked=await waitProject(cookie,id,'clarify');
      expect(asked.revisions.map((r:{id:string})=>r.id)).toEqual([first.revisions[0].id]);
      expect(asked.messages.at(-1)).toMatchObject({role:'assistant',questions});
      expect((await send('POST',url(id)+'/messages',cookie,{text:'Да.'},{'idempotency-key':randomUUID()})).statusCode).toBe(202);
      const edited=await waitProject(cookie,id,'ready');
      expect(resumed).toBe(true);
      expect(edited.revisions).toHaveLength(2);
      expect(edited.revisions[1].id).toBe(first.revisions[0].id);
    }finally{controlledPlan=undefined;}
  });

  it('различает исходник редакции и снимок её дефекта при свободной правке, включая следующий ход', async () => {
    const owner = sessionCookie((await send('POST', '/api/web/session', undefined, { token: aliceInvite })).headers['set-cookie']);
    const { id } = (await send('POST', '/api/web/projects', owner, { name: 'Исходник редакции' })).json().project;
    const history: WebTurnInput[] = [];
    controlledPlan = async input => {
      history.push(input);
      return { kind: 'propose', spec: { ...original, name: `Контроль ${history.length}` }, text: 'Готово.' };
    };
    async function post(text: string, file?: string) {
      const headers = { 'idempotency-key': randomUUID() };
      if (!file) return send('POST', `${url(id)}/messages`, owner, { text }, headers);
      const form = new FormData();
      form.set('text', text);
      form.append('images', new Blob([Buffer.from(image, 'base64')], { type: 'image/png' }), file);
      const request = new Request('http://localhost', { method: 'POST', body: form });
      return send('POST', `${url(id)}/messages`, owner, Buffer.from(await request.arrayBuffer()), {
        ...headers, 'content-type': request.headers.get('content-type')!,
      });
    }
    try {
      expect((await post('Первый вариант', 'reference.png')).statusCode).toBe(202);
      const initial = await waitProject(owner, id, 'ready');
      expect((await post('У опоры на моём скрине пусто снизу и корпус смотрит мимо прохода.', 'defect.png')).statusCode).toBe(202);
      const updated = await waitProject(owner, id, 'ready');
      expect(history[1]).toMatchObject({ revisionId: initial.revisions[0].id, revisionSources: true, images: [
        { name: 'reference.png', source: 'project', originalReference: true },
        { name: 'defect.png', source: 'current', originalReference: false },
      ] });
      expect((await post('Оставь фасады в прежней отделке, а выступ сделай короче.')).statusCode).toBe(202);
      await waitProject(owner, id, 'ready');
      expect(history[2]).toMatchObject({ revisionId: updated.revisions[0].id, revisionSources: true,
        images: [{ name: 'reference.png', source: 'project' }] });
    } finally {
      controlledPlan = undefined;
    }
  });

  it('ограничивает доступ, дедуплицирует изменения и сохраняет предыдущий B3D при сбое', async () => {
    const priorCalls=plannerCalls;
    expect((await send('GET', '/api/web/projects')).statusCode).toBe(401);
    expect((await send('GET', '/api/web/models')).json()).toEqual({ defaultId: glm.id, models: [glm, limitedVision] });
    alice = sessionCookie((await send('POST', '/api/web/session', undefined, { token: aliceInvite })).headers['set-cookie']);
    bob = sessionCookie((await send('POST', '/api/web/session', undefined, { token: bobInvite })).headers['set-cookie']);
    const created = await send('POST', '/api/web/projects', alice, { name: 'Контрольный проект' });
    expect(created.statusCode).toBe(201);
    const { id } = created.json().project;
    expect((await send('GET', url(id), bob)).statusCode).toBe(404);

    const form = new FormData();
    form.append('text', original.name);
    form.append('images', new Blob([Buffer.from(image, 'base64')], { type: 'image/png' }), 'ref.png');
    const upload = new Request('http://localhost', { method: 'POST', body: form });
    const payload = Buffer.from(await upload.arrayBuffer());
    const headers = {
      'idempotency-key': randomUUID(),
      'content-type': upload.headers.get('content-type') ?? '',
    };
    const [first, duplicate] = await Promise.all([
      send('POST', `${url(id)}/messages`, alice, payload, headers),
      send('POST', `${url(id)}/messages`, alice, payload, headers),
    ]);
    expect(first.json().turn.id).toBe(duplicate.json().turn.id);
    const initial = await waitProject(alice, id, 'ready');
    expect(seenImage).toBe(image);
    expect(initial.revisions).toHaveLength(1);
    expect(initial.messages).toMatchObject([
      { modelId: glm.id, modelName: glm.name }, { modelId: glm.id, modelName: glm.name },
    ]);
    const oldHash = digest(JSON.stringify({
      request: { kind: 'chat', text: original.name },
      images: [{ name: 'ref.png', mimeType: 'image/png', hash: digest(Buffer.from(image, 'base64')) }],
    }));
    const saved = await pool.query('SELECT request_hash FROM web_turns WHERE id=$1', [first.json().turn.id]);
    expect(saved.rows[0].request_hash).toBe(oldHash);
    await pool.query("UPDATE web_turns SET request=request-'modelId'-'modelName'-'referenceMode' WHERE id=$1", [first.json().turn.id]);
    const historical = await waitProject(alice, id, 'ready');
    expect(historical.messages.map((message: { modelId: string }) => message.modelId)).toEqual([glm.id, glm.id]);
    const firstRevision = initial.revisions[0];
    const attachment = initial.messages[0].images[0].url;
    expect((await send('GET', attachment, bob)).statusCode).toBe(404);
    expect((await send('GET', attachment, alice)).rawPayload.toString('base64')).toBe(image);
    const firstFile = (await send('GET', firstRevision.bazis.url, alice)).rawPayload;
    expect(firstFile.subarray(0, 4).toString()).toBe('BZ85');
    expect((await send('GET', firstRevision.bazis.url, bob)).statusCode).toBe(404);
    expect((await send('GET', firstRevision.glb.url, alice)).rawPayload.subarray(0, 4).toString()).toBe('glTF');
    const oldPreview = Buffer.from('glTF legacy preview sample');
    await pool.query('UPDATE web_revisions SET preview_version=1, glb=$2 WHERE id=$1', [firstRevision.id, oldPreview]);
    const queries = vi.spyOn(pool, 'query');
    try {
      const [repaired, concurrent] = await Promise.all([
        send('GET', firstRevision.glb.url, alice),
        send('GET', firstRevision.glb.url, alice),
      ]);
      expect(repaired.statusCode).toBe(200);
      expect(repaired.rawPayload.subarray(0, 4).toString()).toBe('glTF');
      expect(repaired.rawPayload.length).toBeGreaterThan(oldPreview.length);
      expect(concurrent.rawPayload).toEqual(repaired.rawPayload);
      const cache = await pool.query('SELECT version,glb FROM web_derived_previews WHERE revision_id=$1', [firstRevision.id]);
      expect(cache.rows).toEqual([{ version: PREVIEW_VERSION, glb: repaired.rawPayload }]);
      const sourceQueries = queries.mock.calls.flatMap(([sql], index) => typeof sql === 'string' && sql.includes('AS archived')
        ? [queries.mock.results[index].value as Promise<pg.QueryResult<{ scene: unknown }>>] : []);
      const sources = await Promise.all(sourceQueries);
      expect(sources.filter(source => source.rows[0]?.scene)).toHaveLength(1);

      queries.mockClear();
      expect(repaired.headers['cache-control']).toBe('private, no-cache');
      expect(repaired.headers.vary).toBe('Cookie');
      expect(repaired.headers.etag).toMatch(/^"[a-f0-9]{64}"$/u);
      const conditional = { 'if-none-match': String(repaired.headers.etag) };
      const unchanged = await send('GET', firstRevision.glb.url, alice, undefined, conditional);
      expect(unchanged.statusCode).toBe(304);
      expect(unchanged.rawPayload).toHaveLength(0);
      expect((await send('GET', firstRevision.glb.url, alice)).rawPayload).toEqual(repaired.rawPayload);
      expect((await send('GET', firstRevision.glb.url, bob, undefined, conditional)).statusCode).toBe(404);
      expect((await send('GET', firstRevision.glb.url, undefined, undefined, conditional)).statusCode).toBe(401);
      expect(queries.mock.calls.some(([sql]) => typeof sql === 'string' && sql.includes('AS archived'))).toBe(false);
    } finally {
      queries.mockRestore();
    }
    const preserved = await pool.query('SELECT glb,b3d FROM web_revisions WHERE id=$1', [firstRevision.id]);
    expect(preserved.rows[0].glb).toEqual(oldPreview);
    expect(preserved.rows[0].b3d).toEqual(firstFile);

    const changes = { baseRevisionId: firstRevision.id, fromId: 'board-oak', toId: 'board-white' };
    const key = { 'idempotency-key': randomUUID() };
    expect((await send('POST', `${url(id)}/materials`, alice, changes, key)).statusCode).toBe(202);
    const second = await waitProject(alice, id, 'ready');
    expect(second.revisions.map((revision: { number: number }) => revision.number)).toEqual([2, 1]);
    expect(second.messages.at(-1).modelId).toBeUndefined();
    const replay = await send('POST', `${url(id)}/materials`, alice, changes, key);
    expect(replay.json().turn.revisionId).toBe(second.activeRevisionId);
    expect((await send('POST', `${url(id)}/materials`, alice, changes, { 'idempotency-key': randomUUID() })).statusCode).toBe(409);
    expect(plannerCalls-priorCalls).toBe(1);

    const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const failed = await send('POST', `${url(id)}/messages`, alice, { text: 'Проверка отката', referenceMode: 'text-only' }, { 'idempotency-key': randomUUID() });
      expect(failed.statusCode).toBe(202);
      const afterFailure = await waitProject(alice, id, 'error');
      expect(seenImage).toBeUndefined();
      expect(afterFailure.activeRevisionId).toBe(second.activeRevisionId);
      expect(afterFailure.revisions).toHaveLength(2);
      expect((await send('GET', firstRevision.bazis.url, alice)).rawPayload).toEqual(firstFile);
      expect(logs.mock.calls.length).toBeGreaterThan(0);
      const serializedLogs = JSON.stringify(logs.mock.calls);
      expect(serializedLogs).not.toContain(aliceInvite);
      expect(serializedLogs).not.toContain(image);
    } finally {
      logs.mockRestore();
    }
  });

  it('считает исходный результат проекта после успешного повтора и разделяет владельцев', async () => {
    const owner=sessionCookie((await send('POST','/api/web/session',undefined,{token:aliceInvite})).headers['set-cookie']);
    const path='/api/web/generation-metrics';
    expect((await send('GET',path)).statusCode).toBe(401);
    const peer=sessionCookie((await send('POST','/api/web/session',undefined,{token:bobInvite})).headers['set-cookie']);
    const peerCounts=(await send('GET',path,peer)).json();
    const originalCounts=(await send('GET',path,owner)).json().firstRequests;
    const project=(await send('POST','/api/web/projects',owner,{name:'Повтор и исходная статистика'})).json().project.id;
    let repaired=false;
    controlledPlan=async()=>{
      if(!repaired)throw Object.assign(new Error('Провайдер временно недоступен.'),{code:'PROVIDER_UNAVAILABLE'});
      return {kind:'propose',spec:original,text:'Собрано.'};
    };
    try {
      const {turn}= (await send('POST',url(project)+'/messages',owner,{text:'Построй шкаф.'},{'idempotency-key':randomUUID()})).json();
      await waitProject(owner,project,'error');
      repaired=true;
      expect((await send('POST',url(project)+'/turns/'+turn.id+'/retry',owner,{generation:0})).statusCode).toBe(202);
      await waitProject(owner,project,'ready');
      const metrics=(await send('GET',path,owner)).json().firstRequests;
      expect(metrics.total).toBe(originalCounts.total+1);
      expect(metrics.failures).toBe(originalCounts.failures+1);
      expect(metrics.built).toBe(originalCounts.built);
      expect(metrics.shares.failures).toBe(metrics.failures/metrics.decisions);
      expect((await send('GET',path,peer)).json()).toEqual(peerCounts);
    } finally { controlledPlan=undefined; }
  });

  it('останавливает новые задания перед выпуском и возобновляет обычную очередь', async () => {
    const owner = alice ?? sessionCookie((await send('POST', '/api/web/session', undefined, { token: aliceInvite })).headers['set-cookie']);
    const acceptance = sessionCookie((await send('POST', '/api/web/session', undefined, { token: 'release-gate-fixture' })).headers['set-cookie']);
    const normalId = (await send('POST', '/api/web/projects', owner, { name: 'Проект перед выпуском' })).json().project.id;
    const acceptanceId = (await send('POST', '/api/web/projects', acceptance, { name: 'Настроечный проект' })).json().project.id;
    const message = { text: 'Создай изделие.' };
    const headers = () => ({ 'idempotency-key': randomUUID() });
    controlledPlan = async () => { throw Object.assign(new Error('Сборка прервалась.'), { code: 'MODEL_INVALID' }); };
    let failedTurn: string;
    try {
      const failed = await send('POST', `${url(normalId)}/messages`, owner, message, headers());
      expect(failed.statusCode).toBe(202);
      failedTurn = failed.json().turn.id;
      await waitProject(owner, normalId, 'error');
    } finally {
      controlledPlan = undefined;
    }

    await pool.query('UPDATE web_release_gate SET paused=true WHERE singleton');
    try {
      const blocked = await send('POST', `${url(normalId)}/messages`, owner, message, headers());
      expect(blocked.statusCode).toBe(503);
      expect(blocked.json().error).toContain('через минуту');
      expect((await send('POST', `${url(normalId)}/turns/${failedTurn}/retry`, owner, { generation: 0 })).statusCode).toBe(503);
      expect((await send('POST', '/api/web/demo', owner)).statusCode).toBe(503);
      expect((await send('GET', url(normalId), owner)).statusCode).toBe(200);
      expect((await send('POST', `${url(acceptanceId)}/messages`, acceptance, message, headers())).statusCode).toBe(202);
      await waitProject(acceptance, acceptanceId, 'ready');
    } finally {
      await pool.query('UPDATE web_release_gate SET paused=false WHERE singleton');
    }
    expect((await send('POST', `${url(normalId)}/turns/${failedTurn}/retry`, owner, { generation: 0 })).statusCode).toBe(202);
    await waitProject(owner, normalId, 'ready');
  });

  it('привязывает свежие и повторные фото к одному ходу и сохраняет явную ссылку на исходное вложение', async () => {
    const owner = alice ?? sessionCookie((await send('POST', '/api/web/session', undefined, { token: aliceInvite })).headers['set-cookie']);
    const { project } = (await send('POST', '/api/web/projects', owner, { name: 'Партии изображений' })).json();
    const messages = `${url(project.id)}/messages`;
    const bytes = await Promise.all(['#601830', '#ad5421', '#415779'].map(background =>
      sharp({ create: { width: 2, height: 2, channels: 3, background } }).png().toBuffer()));
    const expected = (name: string, source: 'current' | 'project', sourceTurnId: string, sourceImageNumber: number, file: Buffer) =>
      ({ name, source, sourceTurnId, sourceImageNumber, data: file.toString('base64') });
    async function turn(text: string, status: 'ready' | 'answered' | 'error', attachments: { name: string; file: Buffer }[] = []) {
      const headers: Record<string, string> = { 'idempotency-key': randomUUID() };
      let payload: object | Buffer = { text };
      if (attachments.length) {
        const form = new FormData();
        form.append('text', text);
        for (const { name, file } of attachments) form.append('images', new Blob([new Uint8Array(file)], { type: 'image/png' }), name);
        const request = new Request('http://localhost', { method: 'POST', body: form });
        payload = Buffer.from(await request.arrayBuffer());
        headers['content-type'] = request.headers.get('content-type')!;
      }
      const response = await send('POST', messages, owner, payload, headers);
      expect(response.statusCode).toBe(202);
      await waitProject(owner, project.id, status);
      return response.json().turn.id as string;
    }

    const observed: WebTurnInput['images'][] = [];
    controlledPlan = async input => {
      observed.push(input.current ? revisionReferenceImages(input) : input.images);
      if (!input.current) return { kind: 'propose', text: 'Собрано.', spec: original };
      if (input.text.startsWith('Не похоже')) throw Object.assign(new Error('Ошибка проверочного планировщика.'), { code: 'MODEL_INVALID' });
      return { kind: 'answer', text: 'Параметры считаны.' };
    };
    try {
      const originalTurn = await turn('Проект шкафа', 'ready', [
        { name: 'plan.png', file: bytes[0] }, { name: 'finish.png', file: bytes[1] },
      ]);
      const failedTurn = await turn('Не похоже, исправь угол', 'error', [
        { name: 'detail.png', file: bytes[2] }, { name: 'repeat.png', file: bytes[0] }, { name: 'duplicate.png', file: bytes[2] },
      ]);
      await turn('Попробуй снова.', 'answered');
      await turn('Смести верхнюю полку.', 'answered');
      await turn('Проверь по исходному фото №2.', 'answered');
      await turn('Проверь detail.png и duplicate.png.', 'answered');
      await turn('Сравни plan.png и detail.png.', 'answered');
      expect(observed).toMatchObject([
        [expected('plan.png', 'current', originalTurn, 1, bytes[0]), expected('finish.png', 'current', originalTurn, 2, bytes[1])],
        [expected('detail.png', 'current', failedTurn, 1, bytes[2]), expected('repeat.png', 'current', failedTurn, 2, bytes[0]), expected('duplicate.png', 'current', failedTurn, 3, bytes[2])],
        [expected('detail.png', 'project', failedTurn, 1, bytes[2]), expected('repeat.png', 'project', failedTurn, 2, bytes[0]), expected('duplicate.png', 'project', failedTurn, 3, bytes[2])],
        [], [expected('finish.png', 'project', originalTurn, 2, bytes[1])],
        [expected('detail.png', 'project', failedTurn, 1, bytes[2]), expected('duplicate.png', 'project', failedTurn, 3, bytes[2])], [],
      ]);
    } finally {
      controlledPlan = undefined;
    }
  });

  it('повторяет старый ход с исходным контекстом и двадцатью вложениями без повторной загрузки', async () => {
    const owner = sessionCookie((await send('POST', '/api/web/session', undefined, { token: aliceInvite })).headers['set-cookie']);
    const { project } = (await send('POST', '/api/web/projects', owner, { name: 'Большая партия' })).json();
    const messages = url(project.id) + '/messages';
    const form = new FormData();
    form.append('text', 'По всем изображениям');
    const hashes: string[] = [];
    for (let index = 0; index < 20; index++) {
      const pixels = randomBytes(540 * 540 * 3);
      const png = await sharp(pixels, { raw: { width: 540, height: 540, channels: 3 } }).png().toBuffer();
      form.append('images', new Blob([new Uint8Array(png)], { type: 'image/png' }), index + '.png');
      hashes.push(digest(png));
    }
    const body = new Request('http://localhost', { method: 'POST', body: form });
    const multipart = Buffer.from(await body.arrayBuffer());
    expect(multipart.length).toBeGreaterThan(16 * 1024 * 1024);
    const key = randomUUID();
    const headers = { 'idempotency-key': key, 'content-type': body.headers.get('content-type')! };
    let readings = 0;
    controlledPlan = async input => {
      if (input.text === 'По всем изображениям') {
        readings++;
        expect(input.current).toBeNull();
        expect(input.history).toEqual([]);
        expect(input.images.map(image => digest(Buffer.from(image.data, 'base64')))).toEqual(hashes);
        expect(input.images.map(image => image.sourceImageNumber)).toEqual(hashes.map((_, i) => i + 1));
        if (readings === 1) throw Object.assign(new Error('Соединение прервалось.'), { code: 'PROVIDER_TIMEOUT' });
      }
      return { kind: 'propose', text: 'Собрано', spec: { ...original, name: input.text } };
    };
    try {
      const accepted = await send('POST', messages, owner, multipart, headers);
      expect(accepted.statusCode).toBe(202);
      const turnId = accepted.json().turn.id;
      const failed = await waitProject(owner, project.id, 'error');
      expect(failed.messages[0]).toMatchObject({ id: turnId, requestKey: key, retry: { turnId, generation: 0 } });
      await send('POST', messages, owner, { text: 'Второе изделие' }, { 'idempotency-key': randomUUID() });
      const next = await waitProject(owner, project.id, 'ready');
      const archive = next.revisions[0].bazis.url;
      const previous = (await send('GET', archive, owner)).rawPayload;
      const retryPath = url(project.id) + '/turns/' + turnId + '/retry';
      const retries = await Promise.all([0, 1].map(() => send('POST', retryPath, owner, { generation: 0 })));
      for (const result of retries) expect(result.json().turn.id).toBe(turnId);
      const final = await waitProject(owner, project.id, 'ready');
      expect(readings).toBe(2);
      expect(final.revisions).toHaveLength(2);
      expect(final.messages.filter((message: {role: string}) => message.role === 'user')).toHaveLength(2);
      expect(final.messages[0].images).toHaveLength(20);
      expect(final.messages[0].retry).toBeUndefined();
      expect((await send('GET', archive, owner)).rawPayload).toEqual(previous);
    } finally { controlledPlan = undefined; }
  }, 30_000);

  it('продолжает обработку двух проектов при переходе между ними', async () => {
    const owner = sessionCookie((await send('POST', '/api/web/session', undefined, { token: aliceInvite })).headers['set-cookie']);
    const first = (await send('POST', '/api/web/projects', owner, { name: 'Фоновая сборка' })).json().project.id;
    const second = (await send('POST', '/api/web/projects', owner, { name: 'Текущий проект' })).json().project.id;
    const started = [deferred<void>(), deferred<void>()], finish = [deferred<void>(), deferred<void>()];
    const pending = async (id: string) => (await send('GET', '/api/web/projects', owner)).json().projects
      .find((p: {id: string}) => p.id === id)?.pending;
    controlledPlan = async input => {
      const lane = input.text === 'Первый' ? 0 : 1;
      started[lane].resolve();
      await finish[lane].promise;
      return { kind: 'propose', text: 'Собрано', spec: original };
    };
    try {
      await send('POST', url(first) + '/messages', owner, { text: 'Первый' }, { 'idempotency-key': randomUUID() });
      await started[0].promise;
      expect((await send('GET', url(second), owner)).json().project.pending).toBe(false);
      await send('POST', url(second) + '/messages', owner, { text: 'Второй' }, { 'idempotency-key': randomUUID() });
      await started[1].promise;
      expect(await pending(first)).toBe(true);
      expect(await pending(second)).toBe(true);
      finish[1].resolve();
      await waitProject(owner, second, 'ready');
      expect(await pending(first)).toBe(true);
      expect(await pending(second)).toBe(false);
      finish[0].resolve();
      expect((await waitProject(owner, first, 'ready')).revisions).toHaveLength(1);
      expect(await pending(first)).toBe(false);
    } finally { finish.forEach(gate => gate.resolve()); controlledPlan = undefined; }
  });

  it('публикует точные правки и материал при двух заблокированных планах, сохраняя порядок и границы очередей', async()=>{
    const owner=sessionCookie((await send('POST','/api/web/session',undefined,{token:aliceInvite})).headers['set-cookie']);
    const make=async(name:string)=>(await send('POST','/api/web/projects',owner,{name})).json().project.id as string;
    const message=(project:string,text:string,key=randomUUID())=>send('POST',url(project)+'/messages',owner,{text},{'idempotency-key':key});
    const [cabinet,first,second,ambiguous,fallback,approval]=await Promise.all(['Сохранённая консоль','Первый фон','Второй фон','Требуется чтение','Нужен другой способ','Согласование']
      .map(make));
    const spec=consoleSpec;
    const starts=[deferred<void>(),deferred<void>()], gates=[deferred<void>(),deferred<void>()];
    const remote='Сделай тумбу глубже по фото и полностью замени устройство ящиков';
    const unsupported='Сделай высоту корпуса 100 мм и добавь 35 полок';
    const forwarded: string[]=[];
    const top=compileWebModel(spec).scene.panels.find(part=>part.role==='top')!;
    const row=top.id+':uSize';
    const draft:DimensionReviewDraft={groups:[{id:top.id,label:top.name,dimensions:[{id:row,label:'Ширина',valueMm:top.max[0]-top.min[0],
      source:'measured',basis:'Размер сохранённой детали.'}]}],snapshot:{kind:'component',spec,bindings:[{row,partId:top.id,axis:'uSize'}],
      brief:'Согласовать исходный размер',notes:[],imageSizes:[]}};
    const initialModels=catalogModels;
    controlledPlan=async input=>{
      if(input.text==='Сохранить исходную консоль')return {kind:'propose',text:'Готово.',spec};
      if(input.text==='Предложи условия сборки')return {kind:'clarify',text:'Согласуйте размер.',dimensionReview:draft};
      if(input.dimensionReview?.action==='confirm')return designWebFurniture(input);
      if(input.text==='Длительная модель 1'||input.text==='Длительная модель 2'){
        const index=input.text.endsWith('1')?0:1;
        starts[index].resolve();
        await gates[index].promise;
        return {kind:'propose',text:'Готово.',spec};
      }
      forwarded.push(input.text);
      return {kind:'clarify',text:'Уточните способ размещения.'};
    };
    const network=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('Локальный тест без внешних запросов'));
    const deferrals=vi.spyOn(WebStore.prototype,'deferLocalEdit');
    try{
      for(const target of [cabinet,ambiguous,fallback]){
        expect((await message(target,'Сохранить исходную консоль')).statusCode).toBe(202);
        await waitProject(owner,target,'ready');
      }
      expect((await message(approval,'Предложи условия сборки')).statusCode).toBe(202);
      const review=(await waitProject(owner,approval,'clarify')).messages.at(-1).dimensionReview;
      const initial=await waitProject(owner,cabinet,'ready'), archive=initial.revisions[0];
      const oldBytes=(await send('GET',archive.bazis.url,owner)).rawPayload;
      await Promise.all([message(first,'Длительная модель 1'),message(second,'Длительная модель 2')]);
      await Promise.all(starts.map(barrier=>barrier.promise));

      const needsModel=await send('POST',url(ambiguous)+'/messages',owner,{text:remote,localEdit:'exact'},
        {'idempotency-key':randomUUID()});
      expect(needsModel.statusCode).toBe(202);
      const needsFallback=await message(fallback,unsupported);
      expect(needsFallback.statusCode).toBe(202);
      await vi.waitFor(async()=>{
        expect(deferrals).toHaveBeenCalledTimes(1);
        const {rows: waiting}=await pool.query<{id:string; status:string; attempts:number; local:string|null}>(
          `SELECT id,status,attempts,request->>'localEdit' AS local FROM web_turns WHERE id=ANY($1::uuid[])`,
          [[needsModel.json().turn.id,needsFallback.json().turn.id]]);
        expect(waiting).toHaveLength(2);
        expect(waiting.every(row=>row.status==='queued'&&row.attempts===0&&row.local===null)).toBe(true);
      });
      expect((await message(ambiguous,'Сделай тумбу глубиной 420 мм')).statusCode).toBe(409);
      expect(forwarded).toEqual([]);

      catalogModels=[];
      const depthText='Сделай тумбу глубиной 400 мм', key=randomUUID(), started=performance.now();
      const [edit,replay]=await Promise.all([message(cabinet,depthText,key),message(cabinet,depthText,key)]);
      expect([200,202]).toContain(replay.statusCode);
      expect(edit.json().turn.id).toBe(replay.json().turn.id);
      const changed=await waitProject(owner,cabinet,'ready');
      const native=await send('GET',changed.revisions[0].bazis.url,owner);
      expect(native.statusCode).toBe(200);
      expect(performance.now()-started).toBeLessThan(5000);
      expect(native.rawPayload.subarray(0,4).toString()).toBe('BZ85');
      expect(native.rawPayload).not.toEqual(oldBytes);
      expect(changed.revisions).toHaveLength(2);
      expect(changed.revisions[0].scene.bounds.max[2]).toBeCloseTo(402.5);
      expect((await send('GET',archive.bazis.url,owner)).rawPayload).toEqual(oldBytes);
      expect((await send('GET',url(cabinet)+'/turns/'+edit.json().turn.id+'/receipt',owner)).json()).toMatchObject({status:'ready',execution:'local-parameters',calls:[]});
      const color=await message(cabinet,'Поменяй цвет ручек на чёрный');
      expect(color.statusCode).toBe(202);
      const black=await waitProject(owner,cabinet,'ready');
      expect(black.revisions).toHaveLength(3);
      expect(black.revisions[0].scene.motions).toEqual(changed.revisions[0].scene.motions);
      expect((await send('GET',url(cabinet)+'/turns/'+color.json().turn.id+'/receipt',owner)).json()).toMatchObject({status:'ready',execution:'local-parameters',calls:[]});
      const fromId=black.revisions[0].scene.panels.find((panel:{role:string})=>panel.role==='side-l').materialId;
      const toId=fromId==='board-oak'?'board-white':'board-oak';
      const material=await send('POST',url(cabinet)+'/materials',owner,{baseRevisionId:black.revisions[0].id,fromId,toId},
        {'idempotency-key':randomUUID()});
      expect(material.statusCode).toBe(202);
      const finished=await waitProject(owner,cabinet,'ready');
      expect(finished.revisions).toHaveLength(4);
      expect(finished.revisions[0].scene.panels.some((panel:{materialId:string})=>panel.materialId===toId)).toBe(true);
      expect((await send('GET',url(cabinet)+'/turns/'+material.json().turn.id+'/receipt',owner)).json()).toMatchObject({status:'ready',calls:[]});
      const confirm=await send('POST',url(approval)+'/messages',owner,{reviewAction:'confirm',reviewId:review.id,reviewVersion:review.version},
        {'idempotency-key':randomUUID()});
      expect(confirm.statusCode).toBe(202);
      expect((await waitProject(owner,approval,'ready')).revisions).toHaveLength(1);
      expect((await send('GET',url(approval)+'/turns/'+confirm.json().turn.id+'/receipt',owner)).json()).toMatchObject({status:'ready',execution:'local-parameters',calls:[]});
      expect(forwarded).toEqual([]);
      for(const background of [first,second])expect((await send('GET',url(background),owner)).json().project.pending).toBe(true);
      expect(network).not.toHaveBeenCalled();

      gates[0].resolve();
      await waitProject(owner,ambiguous,'clarify');
      await waitProject(owner,fallback,'clarify');
      expect(forwarded).toEqual([remote,unsupported]);
      const {rows: [resumed]}=await pool.query('SELECT status,attempts FROM web_turns WHERE id=$1',[needsFallback.json().turn.id]);
      expect(resumed).toMatchObject({status:'clarify',attempts:1});
      expect((await send('GET',url(second),owner)).json().project.pending).toBe(true);
      gates[1].resolve();
      await Promise.all([waitProject(owner,first,'ready'),waitProject(owner,second,'ready')]);
    } finally {
      gates.forEach(gate=>gate.resolve());
      catalogModels=initialModels;
      deferrals.mockRestore();
      network.mockRestore();
      controlledPlan=undefined;
    }
  }, 12_000);

  it('передаёт явно указанную опубликованную опору из того же проекта и сохраняет историю', async () => {
    const owner = alice ?? sessionCookie((await send('POST', '/api/web/session', undefined, { token: aliceInvite })).headers['set-cookie']);
    const otherOwner = bob ?? sessionCookie((await send('POST', '/api/web/session', undefined, { token: bobInvite })).headers['set-cookie']);
    const { project } = (await send('POST', '/api/web/projects', owner, { name: 'Редакции кухни' })).json();
    const { project: other } = (await send('POST', '/api/web/projects', otherOwner, { name: 'Другой проект' })).json();
    const prior = webSpecSchema.parse({ version: 1, name: 'Рамочная кухня', modules: [{ id: 'base', name: 'Шкаф',
      kitchenRow: { id: 'lower', name: 'Нижний ряд', kind: 'lower' }, width: 650, height: 780, depth: 420, doors: 1,
      frontMilling: { count: 1, inset: 22, spacing: 20, cornerRadius: 6, profile: [[-2, 0], [0, 2], [2, 0]] } }] });
    const latest = webSpecSchema.parse({ ...prior, name: 'Гладкая кухня', modules: prior.modules.map(m => ({ ...m, frontMilling: undefined })) });
    const seen: WebTurnInput[] = [];
    controlledPlan = async input => {
      seen.push(input);
      if (!input.current) return { kind: 'propose', text: 'Исходная редакция.', spec: prior };
      if (input.text === 'Замени отделку.') return { kind: 'propose', text: 'Отделка изменена.', spec: latest };
      return { kind: 'answer', text: 'Сверка завершена.' };
    };
    async function post(id: string, cookie: string, text: string, status = 'ready') {
      const result = await send('POST', `${url(id)}/messages`, cookie, { text }, { 'idempotency-key': randomUUID() });
      expect(result.statusCode).toBe(202);
      return waitProject(cookie, id, status);
    }
    try {
      const initial = await post(project.id, owner, 'Создай первую редакцию.');
      const originalB3d = (await send('GET', initial.revisions[0].bazis.url, owner)).rawPayload;
      await post(project.id, owner, 'Замени отделку.');
      expect(seen.every(input => input.referenceEvidence === undefined && input.referenceSpec === undefined)).toBe(true);
      const verified = await post(project.id, owner, 'Сверь с полками из редакции 01.', 'answered');
      expect(verified.revisions).toHaveLength(2);
      expect(seen.at(-1)).toMatchObject({ current: { name: latest.name }, referenceSpec: prior, images: [],
        referenceEvidence: { source: 'published-cad', publication: { number: 1, publishedAt: expect.any(String) },
          rows: [{ id: 'lower', opaqueFronts: 1, milledFronts: 1 }] } });
      expect(seen.at(-1)?.current?.modules[0].frontMilling).toBeUndefined();
      expect((await send('GET', initial.revisions[0].bazis.url, owner)).rawPayload).toEqual(originalB3d);
      const calls = seen.length;
      await post(other.id, otherOwner, 'Сверь как в редакции 01.', 'clarify');
      await post(project.id, owner, 'Сверь как в редакции 02.', 'clarify');
      expect(seen).toHaveLength(calls);
    } finally {
      controlledPlan = undefined;
    }
  });

  it('фиксирует выбор модели и даёт явно исключить референсы при текстовом ходе', async () => {
    const created = await send('POST', '/api/web/projects', alice, { name: 'Сравнение моделей' });
    expect(created.statusCode).toBe(201);
    const { id } = created.json().project;
    const key = () => ({ 'idempotency-key': randomUUID() });
    const post = (body: object, headers = key()) => send('POST', `${url(id)}/messages`, alice, body, headers);
    expect((await post({ text: 'Проверка', modelId: 'opencode/invalid' })).statusCode).toBe(400);
    const offline = await post({ text: 'Проверка', modelId: unavailable.id });
    expect(offline.statusCode).toBe(422);
    expect(offline.json().error).toBe(unavailable.reason);

    const sendReference = async (modelId: string, referenceMode = 'with-references', headers = key()) => {
      const data = new FormData();
      data.append('text', 'Корпус с фото');
      data.append('modelId', modelId);
      data.append('referenceMode', referenceMode);
      data.append('images', new Blob([Buffer.from(image, 'base64')], { type: 'image/png' }), 'photo.png');
      const request = new Request('http://localhost', { method: 'POST', body: data });
      return send('POST', `${url(id)}/messages`, alice, Buffer.from(await request.arrayBuffer()), {
        ...headers, 'content-type': request.headers.get('content-type') ?? '',
      });
    };
    const unsupportedUpload = await sendReference(textModel.id);
    expect(unsupportedUpload.statusCode).toBe(422);
    expect(unsupportedUpload.json().error).toMatch(/не принимает фото/);
    const textWithUpload = await sendReference(glm.id, 'text-only');
    expect(textWithUpload.statusCode).toBe(422);
    expect(textWithUpload.json().error).toMatch(/Уберите новые фото/);

    const visionKey = key();
    const withPhoto = await sendReference(glm.id, 'with-references', visionKey);
    expect(withPhoto.statusCode).toBe(202);
    await waitProject(alice, id, 'ready');
    expect(seenModel).toBe(glm.id);
    expect(seenImage).toBe(image);
    const explicitReplay = await sendReference(glm.id, 'with-references', visionKey);
    expect(explicitReplay.json().turn.id).toBe(withPhoto.json().turn.id);

    const inherited = await post({ text: 'Правка', modelId: textModel.id });
    expect(inherited.statusCode).toBe(422);
    expect(inherited.json().error).toMatch(/Только текст/);
    const settings = { text: 'Сравнение текстовой модели', modelId: textModel.id, referenceMode: 'text-only' };
    const textKey = key();
    const text = await post(settings, textKey);
    expect(text.statusCode).toBe(202);
    const result = await waitProject(alice, id, 'ready');
    expect(seenModel).toBe(textModel.id);
    expect(seenImage).toBeUndefined();
    expect(seenRevision).toBe('Корпус с фото');
    expect(result.messages.slice(-2)).toMatchObject([
      { modelId: textModel.id, modelName: textModel.name, referenceMode: 'text-only' },
      { modelId: textModel.id, modelName: textModel.name, referenceMode: 'text-only' },
    ]);
    expect((await post({ ...settings, modelId: glm.id }, textKey)).statusCode).toBe(409);
    expect((await post({ ...settings, referenceMode: 'with-references' }, textKey)).statusCode).toBe(409);

    catalogModels = allModels.filter((model) => model !== textModel);
    try {
      const replay = await post(settings, textKey);
      expect(replay.statusCode).toBe(200);
      expect(replay.json().turn.id).toBe(text.json().turn.id);
    } finally {
      catalogModels = allModels;
    }
  });

  it('выдаёт владельцу ZIP конкретной редакции из исходных B3D и GLB, даже при новом preview', async () => {
    const created = await send('POST', '/api/web/projects', alice, { name: 'Мебель с материалами' });
    const { id } = created.json().project;
    const accepted = await send('POST', `${url(id)}/messages`, alice, { text: 'Комплект для БАЗИСа' }, {
      'idempotency-key': randomUUID(),
    });
    expect(accepted.statusCode).toBe(202);
    const project = await waitProject(alice, id, 'ready');
    const revision = project.revisions[0];
    expect(revision.bazis.packageFileName).toBe('Мебель с материалами-r1-materials.zip');
    expect(revision.bazis.packageUrl).toBe(`${url(id)}/revisions/${revision.id}/bazis-package`);
    const oldB3d = (await send('GET', revision.bazis.url, alice)).rawPayload;
    const originalGlb = (await pool.query('SELECT glb FROM web_revisions WHERE id=$1', [revision.id])).rows[0].glb;
    const derived = Buffer.from('glTF placeholder derived preview');
    await pool.query('UPDATE web_revisions SET preview_version=$2 WHERE id=$1', [revision.id, PREVIEW_VERSION - 1]);
    await pool.query('INSERT INTO web_derived_previews (revision_id,version,glb) VALUES ($1,$2,$3)', [revision.id, PREVIEW_VERSION, derived]);
    expect((await send('GET', revision.glb.url, alice)).rawPayload).toEqual(derived);

    const path = revision.bazis.packageUrl;
    expect((await send('GET', path)).statusCode).toBe(401);
    expect((await send('GET', path, bob)).statusCode).toBe(404);
    expect((await send('GET', `${url(randomUUID())}/revisions/${revision.id}/bazis-package`, alice)).statusCode).toBe(404);
    const archive = await send('GET', path, alice);
    expect(archive.statusCode).toBe(200);
    expect(archive.headers['content-type']).toBe('application/zip');
    expect(archive.headers['cache-control']).toBe('private, no-store');
    expect(archive.headers['content-disposition']).toContain("filename*=UTF-8''");
    const files = unzipSync(archive.rawPayload);
    expect(Buffer.from(files['model.b3d'])).toEqual(oldB3d);
    const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString('utf8'));
    expect(manifest.revisionId).toBe(revision.id);
    const oak = manifest.textures.find((asset: { imageIds: string[] }) => asset.imageIds.includes('oak-veneer'));
    expect(oak.mimeType).toBe('image/jpeg');
    expect(Buffer.from(files[oak.file])).toEqual(await readFile(new URL('../../packages/web-model/assets/oak-veneer.jpg', import.meta.url)));
    const saved = (await pool.query('SELECT glb,b3d FROM web_revisions WHERE id=$1', [revision.id])).rows[0];
    expect(saved.glb).toEqual(originalGlb);
    expect(saved.b3d).toEqual(oldB3d);
  });

  it('сохраняет PNG в обновлённом предпросмотре и архивном ZIP после удаления текстуры из каталога', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pero-archive-texture-'));
    const texturePath = join(directory, 'Контрольная.png');
    vi.stubEnv('PERO_TEXTURE_DIR', directory);
    try {
      const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#c29d70' } }).png().toBuffer();
      await writeFile(texturePath, bytes);
      const imageId = 'texture-' + digest(bytes).slice(0, 40);
      const target = compileWebModel(original).scene.panels[0].id;
      const styled = webSpecSchema.parse({
        ...original,
        objectEdits: [{
          action: 'setAppearance', target: { kind: 'part', id: target },
          texture: { image: imageId, rotationDeg: 26, scaleMm: 420 },
        }],
      });
      controlledPlan = async () => ({ kind: 'propose', text: 'Сделано.', spec: styled });
      const created = await send('POST', '/api/web/projects', alice, { name: 'Архив PNG' });
      const { id } = created.json().project;
      await send('POST', `${url(id)}/messages`, alice, { text: 'Добавьте образец' }, { 'idempotency-key': randomUUID() });
      const project = await waitProject(alice, id, 'ready');
      const revision = project.revisions[0];
      const savedGlb = (await send('GET', revision.glb.url, alice)).rawPayload;
      await rm(texturePath);
      await pool.query('UPDATE web_revisions SET preview_version=$2 WHERE id=$1', [revision.id, PREVIEW_VERSION - 1]);
      const preview = await send('GET', revision.glb.url, alice);
      expect(preview.statusCode).toBe(200);
      expect(archivedPreviewTextures(preview.rawPayload)?.get(imageId)?.bytes).toEqual(bytes);
      expect((await pool.query('SELECT version FROM web_derived_previews WHERE revision_id=$1', [revision.id])).rows)
        .toEqual([{ version: PREVIEW_VERSION }]);
      expect((await pool.query('SELECT glb FROM web_revisions WHERE id=$1', [revision.id])).rows[0].glb).toEqual(savedGlb);

      const archive = await send('GET', revision.bazis.packageUrl, alice);
      expect(archive.statusCode).toBe(200);
      const files = unzipSync(archive.rawPayload);
      const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString('utf8'));
      const assignment = manifest.materials.find((entry: { textureId: string }) => entry.textureId === imageId);
      expect(assignment).toMatchObject({ rotationDeg: 26, scaleMm: 420, partIds: [target] });
      expect(assignment.nativeMat).toContain('[appearance-');
      expect(Buffer.from(files[assignment.textureFile])).toEqual(bytes);
      expect(Buffer.from(files['model.b3d'])).toEqual((await send('GET', revision.bazis.url, alice)).rawPayload);

      // A valid archive without a trustworthy alias must keep its actual texture binding.
      const unlabelled = Buffer.from(savedGlb);
      const textureName = '"name":"' + imageId + '"';
      const offset = unlabelled.indexOf(textureName, 20, 'utf8');
      expect(offset).toBeGreaterThan(20);
      unlabelled.write('x'.repeat(imageId.length), offset + '"name":"'.length, 'utf8');
      expect(archivedPreviewTextures(unlabelled)?.has(imageId)).toBe(false);
      await writeFile(texturePath, bytes);
      await pool.query('DELETE FROM web_derived_previews WHERE revision_id=$1', [revision.id]);
      await pool.query('UPDATE web_revisions SET glb=$2 WHERE id=$1', [revision.id, unlabelled]);
      const fallback = await send('GET', revision.glb.url, alice);
      expect(fallback.statusCode).toBe(200);
      expect(fallback.rawPayload).toEqual(unlabelled);
      expect((await pool.query('SELECT version FROM web_derived_previews WHERE revision_id=$1', [revision.id])).rowCount).toBe(0);
    } finally {
      controlledPlan = undefined;
      vi.unstubAllEnvs();
      await rm(texturePath, { force: true });
      await rmdir(directory);
    }
  });

  it('пересобирает актуальную спецификацию со старой сметой, сохраняя архивные байты и идемпотентность', async () => {
    publishedRates = {
      version: 'production-at-confirmation', effectiveFrom: '2026-01-10', currency: 'BYN',
      items: [{ id: 'board-oak', sku: 'QA-OAK', unit: 'м²', purchaseUnitSize: '1', price: '24.50' }],
    };
    try {
      const created = await send('POST', '/api/web/projects', alice, { name: 'Пересборка B3D' });
      expect(created.statusCode).toBe(201);
      const { id } = created.json().project;
      const accepted = await send('POST', `${url(id)}/messages`, alice, { text: 'Шкаф для пересборки' }, {
        'idempotency-key': randomUUID(),
      });
      expect(accepted.statusCode).toBe(202);
      const initial = await waitProject(alice, id, 'ready');
      const base = initial.revisions[0];
      expect(base.estimate.priceList.version).toBe('production-at-confirmation');
      expect(base.estimate.subtotal).not.toBe('0.00');
      const archived = (await send('GET', base.bazis.url, alice)).rawPayload;
      const rebuild = `${url(id)}/revisions/${base.id}/rebuild`;
      const key = { 'idempotency-key': randomUUID() };
      expect((await send('POST', rebuild, undefined, undefined, key)).statusCode).toBe(401);
      expect((await send('POST', rebuild, bob, undefined, key)).statusCode).toBe(404);
      expect((await send('POST', rebuild, alice)).statusCode).toBe(400);

      publishedRates = {
        ...publishedRates, version: 'today', effectiveFrom: '2026-02-10',
        items: [{ id: 'board-oak', sku: 'QA-OAK', unit: 'м²', purchaseUnitSize: '1', price: '88.00' }],
      };
      exporterVersion = 'second';
      const observed = { plannerCalls, rateLoads, exports };
      const [first, duplicate] = await Promise.all([
        send('POST', rebuild, alice, undefined, key),
        send('POST', rebuild, alice, undefined, key),
      ]);
      expect([first.statusCode, duplicate.statusCode]).toContain(202);
      expect(first.json().turn.id).toBe(duplicate.json().turn.id);
      const updated = await waitProject(alice, id, 'ready');
      const current = updated.revisions[0];
      expect(updated.revisions.map((revision: { number: number }) => revision.number)).toEqual([2, 1]);
      expect(updated.activeRevisionId).toBe(current.id);
      expect(current.estimate).toEqual(base.estimate);
      expect(updated.messages).toEqual(initial.messages);
      expect(plannerCalls).toBe(observed.plannerCalls);
      expect(rateLoads).toBe(observed.rateLoads);
      expect(exports).toBe(observed.exports + 1);

      const versions = await pool.query(
        'SELECT spec,estimate FROM web_revisions WHERE project_id=$1 ORDER BY number', [id],
      );
      expect(versions.rows).toHaveLength(2);
      expect(versions.rows[1]).toEqual(versions.rows[0]);
      expect((await send('GET', base.bazis.url, alice)).rawPayload).toEqual(archived);
      const newFile = (await send('GET', current.bazis.url, alice)).rawPayload;
      expect(newFile.subarray(0, 4).toString()).toBe('BZ85');
      expect(newFile).not.toEqual(archived);
      expect((await send('GET', current.glb.url, alice)).rawPayload.subarray(0, 4).toString()).toBe('glTF');

      const replay = await send('POST', rebuild, alice, undefined, key);
      expect(replay.statusCode).toBe(200);
      expect(replay.json().turn.revisionId).toBe(current.id);
      expect((await send('POST', rebuild, alice, undefined, { 'idempotency-key': randomUUID() })).statusCode).toBe(409);
      expect((await send('POST', `${url(id)}/revisions/${current.id}/rebuild`, alice, undefined, key)).statusCode).toBe(409);
      expect(exports).toBe(observed.exports + 1);
    } finally {
      publishedRates = undefined;
      exporterVersion = 'first';
    }
  });

  it('передаёт заметку до финала, восстанавливает снимок после переподключения и очищает его после commit', async () => {
    eventOrigin = await app.listen({ host: '127.0.0.1', port: 0 });
    const entered = deferred<WebTurnInput>();
    const proceed = deferred<void>();
    const watch = vi.spyOn(ActivityFeed.prototype, 'watch');
    const peers: Awaited<ReturnType<typeof openActivity>>[] = [];
    controlledPlan = async (input) => {
      input.onActivity?.({ stage: 'reference', title: 'Проверяю референс' });
      input.onActivity?.({
        stage: 'planning', title: 'Контрольная заметка', detail: 'Ширина 800 мм', updateKey: 'note',
      });
      entered.resolve(input);
      await proceed.promise;
      return { kind: 'propose', text: 'Редакция готова.', spec: original };
    };
    try {
      const created = await send('POST', '/api/web/projects', alice, { name: 'Ход сборки' });
      const { id } = created.json().project;
      const request = await send('POST', `${url(id)}/messages`, alice, { text: 'Соберите шкаф' }, {
        'idempotency-key': randomUUID(),
      });
      const pending = request.json();
      expect(pending.project.status).toBe('pending');
      expect(pending.project.activeTurnId).toBe(pending.turn.id);
      const turnId = pending.turn.id;
      const path = `${url(id)}/turns/${turnId}/activity`;
      const input = await entered.promise;
      expect((await send('GET', path)).statusCode).toBe(401);
      expect((await send('GET', path, bob)).statusCode).toBe(404);
      expect((await send('GET', `${url(randomUUID())}/turns/${turnId}/activity`, alice)).statusCode).toBe(404);
      expect((await send('GET', `${url(id)}/turns/${randomUUID()}/activity`, alice)).statusCode).toBe(404);

      const first = await openActivity(eventOrigin + path, alice);
      peers.push(first);
      const snapshot = activityFrame(await first.read());
      expect(snapshot).toMatchObject({ turnId, startedAt: pending.project.activeTurnStartedAt });
      expect(new Date(snapshot.startedAt).toISOString()).toBe(snapshot.startedAt);
      expect(snapshot.steps.map((step) => step.stage)).toEqual(['queue', 'context', 'planning', 'reference', 'planning']);
      const note = snapshot.steps.find((step) => step.title === 'Контрольная заметка')!;
      expect(note.detail).toBe('Ширина 800 мм');
      expect(note).not.toHaveProperty('updateKey');
      input.onActivity?.({
        stage: 'planning', title: 'Контрольная заметка', detail: 'Ширина\u0000 800 мм и 2 секции', updateKey: 'note',
      });
      const updated = activityFrame(await first.read());
      expect(updated.sequence).toBeGreaterThan(snapshot.sequence);
      expect(updated.steps).toHaveLength(snapshot.steps.length);
      expect(updated.steps.at(-1)).toMatchObject({ seq: note.seq, at: note.at, detail: 'Ширина 800 мм и 2 секции' });
      const pendingProject = (await send('GET', url(id), alice)).json().project;
      expect(pendingProject.messages.map((message: { role: string }) => message.role)).toEqual(['user']);
      expect(pendingProject.revisions).toHaveLength(0);

      const subscription = watch.mock.results.at(-1)?.value;
      const detach = vi.spyOn(subscription!, 'detach');
      first.close();
      await vi.waitFor(() => expect(detach).toHaveBeenCalledTimes(1));
      for (let i = 0; i < 35; i++) {
        input.onActivity?.({ stage: 'validation', title: `Проверка ${i}`, detail: 'x'.repeat(350) });
      }
      const second = await openActivity(eventOrigin + path, alice);
      peers.push(second);
      const resumed = activityFrame(await second.read());
      expect(resumed.sequence).toBeGreaterThan(updated.sequence);
      expect(resumed.steps).toHaveLength(32);
      expect(resumed.steps.at(-1)).toMatchObject({ stage: 'validation', title: 'Проверка 34', detail: 'x'.repeat(300) });

      const active = watch.mock.results.at(-1)?.value;
      proceed.resolve();
      const frames: LiveFrame[] = [];
      for (let item = await second.read(); item; item = await second.read()) frames.push(item);
      expect(frames.filter((item) => item.event === 'done')).toEqual([{ event: 'done', data: { turnId } }]);
      expect(frames.at(-1)?.event).toBe('done');
      const latestActivity = frames.filter((item) => item.event === 'activity').at(-1);
      expect(latestActivity?.data.steps.map((step) => step.stage)).toEqual(expect.arrayContaining(['compile', 'export', 'save']));
      expect(active?.snapshot().steps).toEqual([]);

      const final = (await send('GET', url(id), alice)).json().project;
      expect(final.status).toBe('ready');
      expect(final).not.toHaveProperty('activeTurnId');
      expect(final).not.toHaveProperty('activeTurnStartedAt');
      expect(final.messages.filter((message: { role: string }) => message.role === 'assistant')).toHaveLength(1);
      expect(final.messages.at(-1).text).toBe('Редакция готова.');
      const completed = await send('GET', path, alice);
      expect(completed.body).toBe(`event: done\ndata: ${JSON.stringify({ turnId })}\n\n`);
      const stored = await pool.query('SELECT request,reply_text FROM web_turns WHERE id=$1', [turnId]);
      expect(JSON.stringify(stored.rows)).not.toContain('Контрольная заметка');
      expect(JSON.stringify(stored.rows)).not.toContain('Проверка 34');
    } finally {
      proceed.resolve();
      controlledPlan = undefined;
      for (const stream of peers) stream.close();
      watch.mockRestore();
    }
  });

  it.each(['error', 'clarify'] as const)('закрывает поток после фиксации статуса %s и прекращает выдачу отозванной сессии', async (status) => {
    const entered = deferred<void>();
    const proceed = deferred<void>();
    const peers: Awaited<ReturnType<typeof openActivity>>[] = [];
    controlledPlan = async (input) => {
      input.onActivity?.({ stage: 'review', title: 'Проверяю результат' });
      entered.resolve();
      await proceed.promise;
      if (status === 'error') throw Object.assign(new Error('Сборка невозможна.'), { code: 'MODEL_INVALID' });
      return { kind: 'clarify', text: 'Уточните глубину шкафа.' };
    };
    try {
      const project = (await send('POST', '/api/web/projects', alice, { name: 'Терминальное состояние' })).json().project;
      const response = await send('POST', `${url(project.id)}/messages`, alice, { text: 'Проверьте проект' }, {
        'idempotency-key': randomUUID(),
      });
      const turnId = response.json().turn.id;
      const path = `${url(project.id)}/turns/${turnId}/activity`;
      await entered.promise;
      const otherSession = sessionCookie((await send('POST', '/api/web/session', undefined, { token: aliceInvite })).headers['set-cookie']);
      const revoked = await openActivity(eventOrigin + path, otherSession);
      peers.push(revoked);
      activityFrame(await revoked.read());
      expect((await send('DELETE', '/api/web/session', otherSession)).statusCode).toBe(200);
      expect(await revoked.read()).toBeNull();
      expect((await send('GET', path, otherSession)).statusCode).toBe(401);
      const live = await openActivity(eventOrigin + path, alice);
      peers.push(live);
      activityFrame(await live.read());
      proceed.resolve();
      const frames: LiveFrame[] = [];
      for (let item = await live.read(); item; item = await live.read()) frames.push(item);
      expect(frames.filter((item) => item.event === 'done')).toEqual([{ event: 'done', data: { turnId } }]);
      const final = await waitProject(alice, project.id, status);
      expect(final).not.toHaveProperty('activeTurnId');
      expect(final).not.toHaveProperty('activeTurnStartedAt');
      expect((await send('GET', path, alice)).body).toBe(`event: done\ndata: ${JSON.stringify({ turnId })}\n\n`);
      const assistant = final.messages.filter((message: { role: string }) => message.role === 'assistant');
      if (status === 'error') {
        expect(assistant).toHaveLength(0);
        expect(final.error).toBe('Сборка невозможна.');
      } else {
        expect(assistant).toMatchObject([{ text: 'Уточните глубину шкафа.' }]);
      }
    } finally {
      proceed.resolve();
      controlledPlan = undefined;
      for (const stream of peers) stream.close();
    }
  });

  it('сбрасывает старый снимок при перехвате аренды и принимает done только от нового владельца', async () => {
    const attempts = [0, 1].map(() => ({ entered: deferred<WebTurnInput>(), proceed: deferred<void>() }));
    let pass = 0;
    let stream: Awaited<ReturnType<typeof openActivity>> | undefined;
    controlledPlan = async (input) => {
      const number = pass++;
      input.onActivity?.({ stage: 'planning', title: number ? 'Новая попытка' : 'Старая попытка' });
      attempts[number].entered.resolve(input);
      await attempts[number].proceed.promise;
      return { kind: 'propose', text: number ? 'Новая попытка завершилась.' : 'Старый ответ.', spec: original };
    };
    try {
      const project = (await send('POST', '/api/web/projects', alice, { name: 'Повторная аренда' })).json().project;
      const response = await send('POST', `${url(project.id)}/messages`, alice, { text: 'Соберите проект' }, {
        'idempotency-key': randomUUID(),
      });
      const turnId = response.json().turn.id;
      const path = `${url(project.id)}/turns/${turnId}/activity`;
      const old = await attempts[0].entered.promise;
      const store = new WebStore(pool);
      const oldJob = (await pool.query<Job>(
        'SELECT id,project_id,request,lease_token,lease_until,created_at,attempts FROM web_turns WHERE id=$1', [turnId],
      )).rows[0];
      const openReceipt = { id: randomUUID(), providerId: 'opencode-go' as const, modelId: 'lease-fixture',
        stage: 'planning' as const, startedAt: new Date().toISOString(), status: 'running' as const };
      await store.writeProviderReceipt(oldJob, openReceipt);
      stream = await openActivity(eventOrigin + path, alice);
      const initial = activityFrame(await stream.read());
      expect(initial.steps.at(-1)?.title).toBe('Старая попытка');
      await pool.query("UPDATE web_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [turnId]);
      const replacement = await attempts[1].entered.promise;
      expect((await send('GET', `${url(project.id)}/turns/${turnId}/receipt`, alice)).json().calls).toMatchObject([
        { id: openReceipt.id, status: 'failed', errorCode: 'PROVIDER_INTERRUPTED' },
      ]);
      await expect(store.writeProviderReceipt(oldJob, { ...openReceipt, status: 'completed', validation: 'command-validated',
        finishedAt: new Date().toISOString() })).rejects.toThrow('no longer owns');
      let current: ActivitySnapshot;
      do {
        current = activityFrame(await stream.read());
      } while (current.steps.at(-1)?.title !== 'Новая попытка');
      expect(current.sequence).toBeGreaterThan(initial.sequence);
      expect(current.steps.some((step) => step.title === 'Старая попытка')).toBe(false);

      old.onActivity?.({ stage: 'review', title: 'Просроченный статус' });
      attempts[0].proceed.resolve();
      replacement.onActivity?.({ stage: 'review', title: 'Новый владелец выполняет проверку' });
      const verified = activityFrame(await stream.read());
      expect(verified.steps.at(-1)?.title).toBe('Новый владелец выполняет проверку');
      expect(verified.steps.some((step) => step.title === 'Просроченный статус')).toBe(false);
      attempts[1].proceed.resolve();
      const remaining: LiveFrame[] = [];
      for (let item = await stream.read(); item; item = await stream.read()) remaining.push(item);
      expect(remaining.filter((item) => item.event === 'done')).toEqual([{ event: 'done', data: { turnId } }]);
      const final = await waitProject(alice, project.id, 'ready');
      expect(final.messages.at(-1).text).toBe('Новая попытка завершилась.');
      expect(final.revisions).toHaveLength(1);
    } finally {
      for (const attempt of attempts) attempt.proceed.resolve();
      controlledPlan = undefined;
      stream?.close();
    }
  });

  it('даёт done без снимка, если сборка завершилась между чтением статуса и подпиской', async () => {
    const releasePlan = deferred<void>(), statusRead = deferred<void>(), allowConnection = deferred<void>();
    const read = WebStore.prototype.activityTurn;
    const spy = vi.spyOn(WebStore.prototype, 'activityTurn').mockImplementationOnce(async function (
      this: WebStore, ...args: Parameters<WebStore['activityTurn']>
    ) {
      const status = await read.apply(this, args);
      statusRead.resolve();
      await allowConnection.promise;
      return status;
    });
    let peer: Awaited<ReturnType<typeof openActivity>> | undefined;
    controlledPlan = async () => {
      await releasePlan.promise;
      return { kind: 'answer', text: 'Ответ сохранён.' };
    };
    try {
      const project = (await send('POST', '/api/web/projects', alice, { name: 'Подключение во время commit' })).json().project;
      const request = await send('POST', `${url(project.id)}/messages`, alice, { text: 'Ответьте на вопрос' }, {
        'idempotency-key': randomUUID(),
      });
      const turnId = request.json().turn.id;
      const connecting = openActivity(`${eventOrigin}${url(project.id)}/turns/${turnId}/activity`, alice);
      await statusRead.promise;
      releasePlan.resolve();
      await waitProject(alice, project.id, 'answered');
      allowConnection.resolve();
      peer = await connecting;
      expect(await peer.read()).toEqual({ event: 'done', data: { turnId } });
      expect(await peer.read()).toBeNull();
    } finally {
      releasePlan.resolve();
      allowConnection.resolve();
      controlledPlan = undefined;
      peer?.close();
      spy.mockRestore();
    }
  });

  it('закрывает активный SSE при остановке сервера до завершения рабочего задания', async () => {
    const entered = deferred<void>();
    const releasePlan = deferred<void>();
    let peer: Awaited<ReturnType<typeof openActivity>> | undefined;
    let closing: Promise<unknown> | undefined;
    controlledPlan = async () => {
      entered.resolve();
      await releasePlan.promise;
      return { kind: 'answer', text: 'Ответ сохранён.' };
    };
    try {
      const project = (await send('POST', '/api/web/projects', alice, { name: 'Остановка сервера' })).json().project;
      const request = await send('POST', `${url(project.id)}/messages`, alice, { text: 'Ответьте на вопрос' }, {
        'idempotency-key': randomUUID(),
      });
      const turnId = request.json().turn.id;
      await entered.promise;
      peer = await openActivity(`${eventOrigin}${url(project.id)}/turns/${turnId}/activity`, alice);
      activityFrame(await peer.read());
      closing = app.close();
      expect(await peer.read()).toBeNull();
    } finally {
      releasePlan.resolve();
      controlledPlan = undefined;
      peer?.close();
      if (closing) {
        await closing;
        await start();
      }
    }
  });

  it('повторяет только последний неудавшийся ход и сохраняет сообщение, вложение и редакции', async () => {
    const owner = sessionCookie((await send('POST', '/api/web/session', undefined, { token: aliceInvite })).headers['set-cookie']);
    const other = sessionCookie((await send('POST', '/api/web/session', undefined, { token: bobInvite })).headers['set-cookie']);
    const projectId = (await send('POST', '/api/web/projects', owner, { name: 'Повтор той же правки' })).json().project.id;
    const originalMessage = await send('POST', `${url(projectId)}/messages`, owner, { text: 'Исходный шкаф' }, {
      'idempotency-key': randomUUID(),
    });
    const initial = await waitProject(owner, projectId, 'ready');
    const revision = initial.revisions[0];
    const originalArtifact = (await send('GET', revision.bazis.url, owner)).rawPayload;
    const observed: WebTurnInput[] = [];
    let successful = false;
    controlledPlan = async (input) => {
      observed.push(input);
      if (successful) return { kind: 'propose', text: 'Правка выполнена', spec: { ...original, name: 'Обновлённый шкаф' } };
      if (observed.length === 1) throw Object.assign(new Error('Поле frontMilling отсутствует в JSON инструмента.'), { code: 'MODEL_INVALID' });
      throw Object.assign(new Error('Истекло время ответа OpenCode Go.'), { code: 'PROVIDER_TIMEOUT' });
    };
    try {
      const text = 'Исправьте фасад по фото.';
      const form = new FormData();
      form.set('text', text);
      form.set('modelId', glm.id);
      form.append('images', new Blob([Buffer.from(image, 'base64')], { type: 'image/png' }), 'face.png');
      const body = new Request('http://localhost', { method: 'POST', body: form });
      const sent = await send('POST', `${url(projectId)}/messages`, owner, Buffer.from(await body.arrayBuffer()), {
        'idempotency-key': randomUUID(), 'content-type': body.headers.get('content-type')!,
      });
      expect(sent.statusCode).toBe(202);
      const turnId = sent.json().turn.id;
      const retry = `${url(projectId)}/turns/${turnId}/retry`;
      const failed = await waitProject(owner, projectId, 'error');
      expect(failed.retry).toEqual({ turnId, generation: 0 });
      expect(failed.error).not.toMatch(/frontMilling|JSON/);
      const message = failed.messages.at(-1);
      const { retry: firstAttempt, error: firstError, failure: firstFailure, ...savedMessage } = message;
      expect(firstFailure.code).toBe('MODEL_INVALID');
      expect(firstAttempt).toEqual(failed.retry);
      expect(firstError).toBe(failed.error);
      expect(message).toMatchObject({ id: turnId, role: 'user', text });
      expect(message.images).toHaveLength(1);
      expect((await send('POST', retry, other, { generation: 0 })).statusCode).toBe(404);
      expect((await send('POST', `${url(projectId)}/turns/${originalMessage.json().turn.id}/retry`, owner, { generation: 0 })).statusCode).toBe(409);

      const attempts = await Promise.all([send('POST', retry, owner, { generation: 0 }), send('POST', retry, owner, { generation: 0 })]);
      expect(attempts.map(result => result.json().turn.id)).toEqual([turnId, turnId]);
      expect(attempts.every(result => [200, 202].includes(result.statusCode))).toBe(true);
      const again = await waitProject(owner, projectId, 'error');
      expect(again.retry).toEqual({ turnId, generation: 1 });
      expect(again.error).toBe('Истекло время ответа OpenCode Go.');
      expect(observed).toHaveLength(2);
      expect(again.messages.at(-1)).toEqual({ ...savedMessage, retry: again.retry, error: again.error,
        failure: {...firstFailure, code: 'PROVIDER_TIMEOUT'} });
      expect(again.revisions.map((item: { id: string }) => item.id)).toEqual([revision.id]);

      successful = true;
      const accepted = await send('POST', retry, owner, { generation: 1 });
      expect(accepted.statusCode).toBe(202);
      const completed = await waitProject(owner, projectId, 'ready');
      expect(completed.retry).toBeUndefined();
      const user = completed.messages.filter((item: { id: string }) => item.id === turnId);
      expect(user).toHaveLength(1);
      expect(user[0]).toMatchObject({ ...savedMessage, modelId: glm.id });
      expect(user[0]).not.toHaveProperty('retry');
      expect(observed).toHaveLength(3);
      for (const input of observed) {
        expect(input.text).toBe(text);
        expect(input.modelId).toBe(glm.id);
        expect(input.images).toMatchObject([{ name: 'face.png', data: image }]);
      }
      expect(completed.revisions.map((item: { number: number }) => item.number)).toEqual([2, 1]);
      expect((await send('GET', revision.bazis.url, owner)).rawPayload).toEqual(originalArtifact);
      expect((await send('POST', retry, owner, { generation: 1 })).statusCode).toBe(200);
      expect((await send('POST', retry, owner, { generation: 0 })).statusCode).toBe(409);
      expect(observed).toHaveLength(3);
    } finally {
      controlledPlan = undefined;
    }
  });

  it('переиспользует общий демопроект, сохраняет его редакции и очищает только истёкшие копии', async () => {
    const sessions = await pool.query('SELECT count(*)::int AS count FROM web_sessions');
    const visits = await Promise.all(Array.from({ length: 8 }, () => send('POST', '/api/web/demo')));
    const ids = new Set(visits.map((visit) => visit.json().project.id));
    expect(ids.size).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM web_sessions')).rows).toEqual(sessions.rows);
    const id = visits[0].json().project.id;
    const marker = sessionCookie(visits[0].headers['set-cookie']);
    const demo = await waitProject(marker, id, 'ready');
    expect(demo.revisions).toHaveLength(1);
    expect(demo.messages.every((message: { modelId?: string }) => !message.modelId)).toBe(true);
    const oldFileUrl = demo.revisions[0].bazis.url;
    const oldFile = (await send('GET', oldFileUrl, marker)).rawPayload;
    expect((await send('POST', `${url(id)}/messages`, marker, { text: 'Правка' }, { 'idempotency-key': randomUUID() })).statusCode).toBe(403);
    expect((await send('GET', url(id), bob)).statusCode).toBe(404);

    const oldOwner = `demo:${randomUUID()}`;
    const oldToken = randomBytes(32).toString('base64url');
    const legacy = await pool.query(
      "INSERT INTO web_projects (owner_key,name,is_demo) VALUES ($1,'Прежний образец',true) RETURNING id", [oldOwner],
    );
    await pool.query(
      "INSERT INTO web_sessions (token_hash,owner_key,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
      [digest(oldToken), oldOwner],
    );
    await app.close();
    await start(2);
    const legacyId = legacy.rows[0].id;
    const legacyCookie = `pero_web_session=${oldToken}`;
    expect((await send('GET', url(legacyId), legacyCookie)).statusCode).toBe(200);

    const resumed = await send('POST', '/api/web/demo');
    expect(resumed.json().project.id).toBe(id);
    const current = await waitProject(marker, id, 'ready');
    expect(current.revisions.map((revision: { number: number }) => revision.number)).toEqual([2, 1]);
    expect((await send('GET', oldFileUrl, marker)).rawPayload).toEqual(oldFile);
    expect(current.revisions[0].scene.bounds.max[0]).toBe(800);

    await pool.query("UPDATE web_sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [digest(oldToken)]);
    expect((await send('GET', url(legacyId), legacyCookie)).statusCode).toBe(401);
    await app.close();
    await start(2);
    expect((await pool.query('SELECT id FROM web_projects WHERE id=$1', [legacyId])).rowCount).toBe(0);
    expect((await send('GET', url(id), marker)).statusCode).toBe(200);
  });
});
