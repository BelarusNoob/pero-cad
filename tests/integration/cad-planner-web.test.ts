import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import sharp from 'sharp';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultDecorCatalog } from '@bazis/web-model';
import { CadPlannerProposals } from '../../apps/api/src/web/cad-planner-proposals.js';
import { digest } from '../../apps/api/src/web/storage.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { readNativeArtifact } from '../../packages/web-model/src/native-artifact.js';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.js';
import type { callModel } from '../../packages/web-model/src/go.js';
import { cadWebEnabled, cadWebPrefix as prefix, useCadWebFixture } from './cad-web-fixture.js';

describe.skipIf(!cadWebEnabled)('импорт и проекты CAD через веб-API', () => {
  const fixture = useCadWebFixture();
  const { callPlannerModel, nativeExportCount } = fixture;
  let app: FastifyInstance;
  let pool: pg.Pool;
  let httpOrigin: string;
  let alice: string;
  let bob: string;

  beforeAll(() => {
    ({ app, pool, httpOrigin, alice, bob } = fixture.resources());
  });

  it('проверяет доступ до чтения каталога конструкций и запрещает неизвестные поля индекса',async()=>{
    const {writeFile,rm}=await import('node:fs/promises');
    const {join}=await import('node:path');
    const file=join(fixture.resources().objectRoot,'test-'+randomUUID()+'.json');
    const url=prefix+'/planner/knowledge';
    const headers={cookie:alice};
    vi.stubEnv('PERO_CONSTRUCTION_INDEX',file);
    try {
      expect((await app.inject({url})).statusCode).toBe(401);
      expect((await app.inject({url,headers})).statusCode).toBe(503);
      const card={id:'a'.repeat(20),source:'b'.repeat(20),kind:'b3d',family:'Шкаф',scope:'assembly',completed:true,
        coverage:'partial',width:600,height:720,depth:400,boxes:[{min:[0,0,0],max:[600,18,400],thickness:18,
          role:'Полка',stock:'ЛДСП',rectangular:true,edges:1,cuts:0}],materials:['ЛДСП'],tags:['Полка'],examples:1,pattern:'c'.repeat(20)};
      await writeFile(file,JSON.stringify({version:1,cards:[{...card,project:'private'}]}));
      const unsafe=await app.inject({url,headers});
      expect(unsafe.statusCode).toBe(503);
      expect(unsafe.body).not.toContain('private');
      await writeFile(file,JSON.stringify({version:1,cards:[card]}));
      const page=await app.inject({url:url+'?q='+encodeURIComponent('шкаф')+'&thickness=18',headers});
      expect(page.statusCode,page.body).toBe(200);
      expect(page.headers['cache-control']).toContain('no-store');
      expect(page.json()).toMatchObject({total:1,items:[{family:'Шкаф'}]});
      expect((await app.inject({url:url+'?thickness=16',headers})).json().total).toBe(0);
      expect((await app.inject({url:url+'/'+card.id,headers})).json().card.boxes).toEqual(card.boxes);
      const side=(x:number)=>({...card.boxes[0],role:'Боковина',min:[x,0,0],max:[x+18,720,400]});
      const eligible={...card,materialized:true,boxes:[side(0),side(582),{...card.boxes[0],min:[18,0,0],max:[582,18,400]}]};
      await writeFile(file,JSON.stringify({version:1,cards:[eligible]}));
      const list=await app.inject({url:url+'?reusable=1',headers});
      expect(list.json().items).toHaveLength(1);
      const root=prefix+'/planner/projects';
      const created=await app.inject({method:'POST',url:root,headers:{...headers,'idempotency-key':randomUUID()},
        payload:{name:'Полка',mode:'product'}});
      const {project}=created.json();
      const address=root+'/'+project.id;
      const source=new FormData();
      source.append('purpose','reference');
      source.append('file',new Blob([await sharp({create:{channels:3,width:120,height:100,background:'#223344'}}).png().toBuffer()],
        {type:'image/png'}),'cabinet.png');
      const upload=new Request('http://localhost',{method:'POST',body:source});
      const uploaded=await app.inject({method:'POST',url:address+'/sources',headers:{...headers,'content-type':upload.headers.get('content-type')!},
        payload:Buffer.from(await upload.arrayBuffer())});
      const rendition=uploaded.json().rendition.id;
      const brief='Открытый шкаф для книг';
      callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify({sources:[1],layout:'Корпус',
        parts:[{name:'Шкаф',shape:'Прямые панели',position:'Справа',finish:'Дерево'}],frame:[],joints:[],unknowns:[]})});
      callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify({kind:'clarify',message:'Какая ширина шкафа?'})});
      const question=await app.inject({method:'POST',url:address+'/command-proposal',headers,payload:{
        instruction:brief,baseRevisionId:project.revision.id,renditions:[rendition],
      }});
      expect(question.json().matches[0].id).toBe(card.id);
      const request={method:'POST' as const,url:address+'/command-proposal',headers,payload:{
        instruction:brief,baseRevisionId:project.revision.id,renditions:[rendition],reuse:{card:card.id,width:800,height:720,depth:400},
      }};
      expect((await app.inject({...request,headers:{cookie:bob}})).statusCode).toBe(404);
      const proposed=await app.inject(request);
      expect(proposed.statusCode,proposed.body).toBe(200);
      expect(proposed.json().summary.join(' ')).toContain(card.source);
      expect(callPlannerModel).toHaveBeenCalledTimes(2);
      expect((await app.inject({url:address,headers})).json().project.revision.id).toBe(project.revision.id);
      const applied=await app.inject({method:'POST',url:address+'/proposals/'+proposed.json().id+'/apply',
        headers:{...headers,'idempotency-key':randomUUID()}});
      expect(applied.json().project.revision.snapshot.product.spec.panels[2].uSize).toBe(764);
      callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify({kind:'clarify',message:'На сколько сместить полку?'})});
      const next=await app.inject({method:'POST',url:address+'/command-proposal',headers,payload:{
        baseRevisionId:applied.json().project.revision.id,instruction:'Смести полку.'}});
      expect(next.statusCode).toBe(200);
      const context=JSON.stringify(callPlannerModel.mock.calls.at(-1)?.[0].messages);
      expect(context).toContain(brief);
      expect(context).toContain('data:image/png;base64,');
    } finally {vi.unstubAllEnvs();await rm(file,{force:true});}
  });

  it('начинает отдельное изделие с двух фотографий, задаёт вопрос и сохраняет модель только по подтверждению', async () => {
    const root = prefix + '/planner/projects';
    const headers = { cookie: alice };
    const created = await app.inject({method:'POST',url:root,headers:{...headers,'idempotency-key':randomUUID()},
      payload:{name:'Тумба из фото',mode:'product'}});
    expect(created.statusCode,created.body).toBe(201);
    const {project}=created.json();
    expect(project.revision.snapshot.product.turns).toEqual([]);
    const url=root+'/'+project.id;
    const files:string[]=[];
    for (const background of ['#ffcc11','#66ff55']) {
      const bytes=await sharp({create:{channels:3,width:120,height:100,background}}).png().toBuffer();
      const form=new FormData();
      form.append('purpose','reference');
      form.append('file',new Blob([bytes],{type:'image/png'}),'example.png');
      const request=new Request('http://localhost',{method:'POST',body:form});
      const added=await app.inject({method:'POST',url:url+'/sources',headers:{...headers,'content-type':request.headers.get('content-type')!},
        payload:Buffer.from(await request.arrayBuffer())});
      expect(added.statusCode,added.body).toBe(201);
      files.push(added.json().rendition.id);
    }
    const ask=(instruction:string)=>app.inject({method:'POST',url:url+'/command-proposal',headers,
      payload:{baseRevisionId:project.revision.id,instruction,renditions:files}});
    const clarify={kind:'clarify',message:'Уточните глубину',questions:[{question:'Глубина тумбы?',unit:'mm'}]};
    const observed={sources:[1,2],layout:'Один блок',parts:[{name:'Тумба',shape:'Прямоугольник',position:'В центре',finish:'Светлая'}],
      frame:[],joints:[],unknowns:[]};
    callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(observed)});
    callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(clarify)});
    expect((await ask('')).json()).toMatchObject(clarify);
    const input=callPlannerModel.mock.calls[0][0];
    expect(JSON.stringify(input.messages).match(/data:image\//gu)).toHaveLength(2);
    expect(input.goProfile?.model).toBe('deepseek-v4.1-flash');
    expect(input.goProfile?.effort).toBe('max');
    const product={kind:'design',message:'Тумба с двумя ящиками',spec:{version:1,name:'Тумба',modules:[
      {id:'base',name:'Корпус',width:600,height:720,depth:420,drawers:2}]}};
    callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(observed)});
    callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(product)});
    const matched={verdict:'match',compared:[1,2],observations:['Два фасада'],differences:[]};
    callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify({...matched,verdict:'different',differences:['Отсутствует подписанный цоколь высотой 50 мм']})});
    callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify({kind:'edit',message:'Исправлен корпус',
      operations:[{action:'setParameters',target:{kind:'module',id:'base'},params:{plinth:50}}]})});
    callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(matched)});
    const preparedCount=nativeExportCount();
    const candidate=await ask('Ширина 600 мм, высота 720 мм, глубина 420 мм, два ящика.');
    expect(candidate.statusCode,candidate.body).toBe(200);
    expect(candidate.json().kind).toBe('proposal');
    expect(nativeExportCount()).toBe(preparedCount+1);
    expect((await app.inject({url,headers})).json().project.revision.id).toBe(project.revision.id);
    const applied=await app.inject({method:'POST',url:url+'/proposals/'+candidate.json().id+'/apply',
      headers:{...headers,'idempotency-key':randomUUID()}});
    expect(applied.statusCode,applied.body).toBe(201);
    const rev=applied.json().project.revision;
    expect(rev.snapshot.product.spec.modules[0].drawers).toBe(2);
    expect(rev.snapshot.product.spec.modules[0].plinth).toBe(50);
    expect(rev.snapshot.product.visual).toMatchObject({verdict:'match',corrections:1});
    expect(rev.snapshot.product.observation).toEqual(observed);
    const listed=(await app.inject({url:root,headers})).json().projects.find((item:{id:string})=>item.id===project.id);
    expect(listed).toMatchObject({name:'Тумба из фото',productInfo:{status:rev.snapshot.product.checks.modelStatus,
      panels:rev.snapshot.product.checks.panelCount}});
    expect(rev.snapshot.product.turns).toHaveLength(1);
    expect(rev.snapshot.sourceInputs.map((r:{renditionId:string})=>r.renditionId)).toEqual(files);
    const model=(await app.inject({url:url+'/revisions/'+rev.id+'/scene',headers})).json();
    expect(model.panels.filter((p:{role:string})=>p.role==='drawer-front')).toHaveLength(2);
    expect(model.panels.some((p:{moduleId:string})=>p.moduleId==='room-context')).toBe(false);
    expect((await app.inject({url:url+'/revisions/'+rev.id+'/b3d',headers})).statusCode).toBe(200);
    expect(nativeExportCount()).toBe(preparedCount+1);
    const partId=model.panels.find((p:{role:string})=>p.role==='drawer-front').id;
    const {continueInstruction}=await import('../../apps/web/src/ClarificationDialog.js');
    const beforePaint=callPlannerModel.mock.calls.length;
    const paint={kind:'edit',message:'Перекрашен фасад',operations:[
      {action:'setAppearance',target:{kind:'part',id:partId},params:{color:'#673332'}},
    ]};
    const unrelated='Отличается цвет боковины';
    for(const decision of [paint,{...matched,verdict:'different',differences:[unrelated]}])
      callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(decision)});
    const recolor=await app.inject({method:'POST',url:url+'/command-proposal',headers,payload:{
      baseRevisionId:rev.id,instruction:'Поменяй только цвет '+partId+' на #673332.'}});
    expect(recolor.statusCode,recolor.body).toBe(200);
    expect(callPlannerModel.mock.calls.length-beforePaint).toBe(2);
    expect(recolor.json().summary.join(' ')).toContain(unrelated);
    expect(recolor.json().pendingQuestion).toBeUndefined();
    const paintedUrl=url+'/proposals/'+recolor.json().id;
    const painted=(await app.inject({url:paintedUrl+'/scene',headers})).json();
    const others=(p:{id:string})=>p.id!==partId;
    expect(painted.panels.filter(others)).toEqual(model.panels.filter(others));
    expect((await app.inject({method:'DELETE',url:paintedUrl,headers})).statusCode).toBe(204);
    const paintRequest=(instruction:string,continuePreview?:string)=>app.inject({method:'POST',
      url:url+'/command-proposal',headers,payload:{baseRevisionId:rev.id,instruction,continuePreview}});
    const neighbor=model.panels.find((p:{id:string})=>p.id!==partId).id;
    const disputed={...matched,verdict:'different',differences:[unrelated]};
    const unexpected={...paint,operations:[{...paint.operations[0],target:{kind:'part',id:neighbor}}]};
    for(const decision of [paint,disputed,unexpected,paint,disputed])
      callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(decision)});
    const shade=await paintRequest('Поменяй только цвет '+partId+' на тёмно-красный.');
    expect(shade.json().pendingQuestion).toBeDefined();
    const clarified=await paintRequest('Оставь прежний оттенок красного.',shade.json().id);
    expect(clarified.statusCode,clarified.body).toBe(200);
    expect(clarified.json().pendingQuestion).toBeDefined();
    expect(callPlannerModel.mock.calls.length-beforePaint).toBe(7);
    const ambiguous='Поменяй только цвет '+partId+' и '+neighbor+' не меняй.';
    for(const decision of [paint,paint,matched])
      callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(decision)});
    const questionAboutParts=await paintRequest(ambiguous);
    expect(questionAboutParts.json().kind).toBe('clarify');
    const confirmed=await paintRequest(continueInstruction(ambiguous,[{question:questionAboutParts.json().message,answer:'Только '+partId}]));
    expect(confirmed.json().kind).toBe('proposal');
    expect(confirmed.json().pendingQuestion).toBeUndefined();
    const both={...paint,operations:[...paint.operations,...unexpected.operations]};
    for(const decision of [both,matched])
      callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(decision)});
    const pair=await paintRequest(continueInstruction(ambiguous,[{question:questionAboutParts.json().message,answer:partId+'\n'+neighbor}]));
    expect(pair.json().kind).toBe('proposal');
    const pairUrl=url+'/proposals/'+pair.json().id;
    const two=(await app.inject({url:pairUrl+'/scene',headers})).json();
    expect(two.panels.filter((p:{id:string,materialId:string},i:number)=>p.materialId!==model.panels[i].materialId)).toHaveLength(2);
    expect((await app.inject({method:'DELETE',url:pairUrl,headers})).statusCode).toBe(204);
    for(const preview of [shade,clarified,confirmed]){
      const address=url+'/proposals/'+preview.json().id;
      expect((await app.inject({url:address+'/scene',headers})).json().panels.filter(others)).toEqual(model.panels.filter(others));
      expect((await app.inject({method:'DELETE',url:address,headers})).statusCode).toBe(204);
    }
    const decorId=defaultDecorCatalog().page({limit:1}).items[0].id;
    const styled=await app.inject({method:'POST',url:url+'/appearance', headers:{...headers,'idempotency-key':randomUUID()},
      payload:{baseRevisionId:rev.id,changes:[{partId,decorId}]}});
    expect(styled.statusCode,styled.body).toBe(201);
    const resized={kind:'edit',message:'Ширина 640 мм',operations:[
      {action:'setParameters',target:{kind:'module',id:'base'},params:{width:640}},
    ]};
    callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(resized)});
    callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(matched)});
    const update=await app.inject({method:'POST',url:url+'/command-proposal',headers,payload:{
      baseRevisionId:styled.json().project.revision.id,instruction:'Увеличь ширину до 640 мм.'}});
    expect(update.statusCode,update.body).toBe(200);
    const saved=await app.inject({method:'POST',url:url+'/proposals/'+update.json().id+'/apply',
      headers:{...headers,'idempotency-key':randomUUID()}});
    expect(saved.json().project.revision.snapshot.appearance).toEqual([{partId,decorId}]);
    expect(saved.json().project.revision.snapshot.product.turns).toHaveLength(2);
    const revision=saved.json().project.revision;
    const edit={kind:'edit',message:'Высота 750 мм',operations:[
      {action:'setParameters',target:{kind:'module',id:'base'},params:{height:750}},
    ]};
    const duplicate={...edit,operations:[{action:'addSource',target:{kind:'module',id:'base'},params:{width:640}}]};
    for (const decision of [edit,{...matched,verdict:'different',differences:['Уточнить обрамление']},duplicate,duplicate])
      callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(decision)});
    const held=await app.inject({method:'POST',url:url+'/command-proposal',headers,payload:{
      baseRevisionId:revision.id,instruction:'Увеличь высоту до 750 мм.'}});
    expect(held.statusCode,held.body).toBe(200);
    expect(held.json().summary.join(' ')).toContain('Уточнить обрамление');
    expect(held.json().summary.join(' ')).toContain('исправление отклонено');
    expect(held.json().pendingQuestion.kind).toBe('clarify');
    expect((await app.inject({method:'POST',url:url+'/proposals/'+held.json().id+'/apply',
      headers:{...headers,'idempotency-key':randomUUID()}})).statusCode).toBe(422);
    expect((await app.inject({url,headers})).json().project.revision.id).toBe(revision.id);
    const projected=(await app.inject({url:url+'/proposals/'+held.json().id+'/scene',headers})).json();
    expect(projected.bounds.max[1]).toBe(750);
    const pendingShelf={kind:'clarify',message:'Уточните положение полки',questions:[{question:'Высота полки?',unit:'mm'}]};
    for (const decision of [edit,{...matched,verdict:'different',differences:['Измените полки']},pendingShelf])
      callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(decision)});
    const waiting=await app.inject({method:'POST',url:url+'/command-proposal',headers,payload:{
      baseRevisionId:revision.id,instruction:'Увеличь высоту до 750 мм.'}});
    expect(waiting.statusCode,waiting.body).toBe(200);
    expect(waiting.json()).toMatchObject({kind:'proposal',pendingQuestion:pendingShelf});
    const draftId=waiting.json().id;
    const draftUrl=url+'/proposals/'+draftId;
    expect((await app.inject({url:draftUrl+'/scene',headers})).json().bounds.max[1]).toBe(750);
    expect((await app.inject({method:'POST',url:draftUrl+'/apply',headers:{...headers,'idempotency-key':randomUUID()}})).statusCode).toBe(422);
    const continueTask=(continuePreview:string)=>app.inject({method:'POST',url:url+'/command-proposal',headers,payload:{
      baseRevisionId:revision.id,instruction:'Высота 750 мм. Добавь вторую полку.',continuePreview}});
    expect((await continueTask(update.json().id)).statusCode).toBe(422);
    const shelves={kind:'edit',message:'Вторая полка',operations:[
      {action:'setParameters',target:{kind:'module',id:'base'},params:{shelves:2}},
    ]};
    for(const decision of [shelves,matched])
      callPlannerModel.mockResolvedValueOnce({role:'assistant',content:JSON.stringify(decision)});
    const resumed=await continueTask(draftId);
    expect(resumed.statusCode,resumed.body).toBe(200);
    expect(resumed.json().pendingQuestion).toBeUndefined();
    const continued=(await app.inject({url:url+'/proposals/'+resumed.json().id+'/scene',headers})).json();
    expect(continued.bounds.max[1]).toBe(750);
    expect(continued.panels.filter((p:{role:string})=>p.role==='shelf')).toHaveLength(2);
    expect((await app.inject({url,headers})).json().project.revision.id).toBe(revision.id);
    for(const id of [held.json().id,draftId,resumed.json().id])
      expect((await app.inject({method:'DELETE',url:url+'/proposals/'+id,headers})).statusCode).toBe(204);
  });

  it('хранит пустую сцену, открытый контур и закрытое помещение с косой стеной', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 4000, depthMm: 2400, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const empty = { ...room, wallGraph: { vertices: [], walls: [] } };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-arbitrary-walls' },
      payload: { name: 'Пустая сцена для рисования', room: empty },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { project } = created.json();
    const path = `${route}/${project.id}`;
    const revisionPath = (revisionId: string) => `${path}/revisions/${revisionId}`;
    const scene = async (revisionId: string): Promise<Scene> =>
      (await app.inject({ url: revisionPath(revisionId) + '/scene', headers })).json();
    const parts = (model: Scene) => [...model.panels, ...(model.solids ?? [])];
    expect(parts(await scene(project.revision.id))).toHaveLength(0);
    const vertices = [
      { id: 'a', xMm: 0, zMm: 2400 }, { id: 'b', xMm: 4000, zMm: 2400 },
      { id: 'c', xMm: 2200, zMm: 0 }, { id: 'd', xMm: 0, zMm: 0 },
    ];
    const wall = (id: string, startVertexId: string, endVertexId: string) => ({ id, startVertexId, endVertexId });
    const open = [wall('wall-1', 'a', 'b'), wall('wall-2', 'b', 'c'), wall('wall-3', 'c', 'd')];
    const save = (baseRevisionId: string, walls: typeof open, key: string) => app.inject({
      method: 'POST', url: path + '/revisions', headers: { ...headers, 'idempotency-key': key },
      payload: { baseRevisionId, room: { ...room, wallGraph: { vertices, walls } }, blocks: [] },
    });
    const first = await save(project.revision.id, open, 'planner-open-chain');
    expect(first.statusCode, first.body).toBe(201);
    const initial = first.json().project.revision;
    expect(initial.snapshot.room.wallGraph).toEqual({ vertices, walls: open });
    const walls = parts(await scene(initial.id));
    expect(walls.filter(part => part.role === 'room-wall')).toHaveLength(3);
    expect(walls.some(part => part.role === 'room-floor')).toBe(false);
    const final = [ ...open, wall('wall-4', 'd', 'a') ];
    const closed = await save(initial.id, final, 'planner-closed-chain');
    expect(closed.statusCode, closed.body).toBe(201);
    const current = closed.json().project.revision;
    expect(current.snapshot.room.wallGraph).toEqual({ vertices, walls: final });
    const model = parts(await scene(current.id));
    expect(model.filter(part => part.role === 'room-wall')).toHaveLength(4);
    expect(model.filter(part => part.role === 'room-floor')).toHaveLength(1);
    expect((await app.inject({ url: revisionPath(current.id) + '/glb', headers })).rawPayload.subarray(0, 4).toString())
      .toBe('glTF');
    expect(parts(await scene(initial.id)).some(part => part.role === 'room-floor')).toBe(false);
    const crossed = await save(current.id, [
      wall('wall-1', 'a', 'c'), wall('wall-2', 'c', 'b'), wall('wall-3', 'b', 'd'), wall('wall-4', 'd', 'a'),
    ], 'planner-crossed-chain');
    expect(crossed.statusCode).toBe(422);
    await expect(pool.query(`
      INSERT INTO cad_revisions (project_id, kind, number, planner_snapshot, scene, glb)
      SELECT project_id, kind, number + 1, planner_snapshot #- '{room,wallGraph}', scene, glb
      FROM cad_revisions WHERE id=$1
    `, [current.id])).rejects.toMatchObject({ code: '23514' });
    const obsoleteSave = await app.inject({
      method: 'POST', url: path + '/revisions', headers: { ...headers, 'idempotency-key': 'planner-obsolete-contour-save' },
      payload: { baseRevisionId: current.id, room, blocks: [] },
    });
    expect(obsoleteSave.statusCode).toBe(422);
  });

  it('принимает максимально длинные идентификаторы графа в HTTP-запросе', async () => {
    const label = (prefix: string, index: number) => prefix + index.toString().padStart(127, '0');
    const vertices = Array.from({ length: 128 }, (_, index) => ({ id: label('v', index), xMm: index * 100, zMm: 0 }));
    const walls = vertices.slice(1).map((vertex, index) => ({
      id: label('w', index), startVertexId: vertices[index].id, endVertexId: vertex.id,
    }));
    const payload = { name: 'Максимальный контур', room: {
      widthMm: 12700, depthMm: 100, heightMm: 2600, wallThicknessMm: 100, openings: [], wallGraph: { vertices, walls },
    } };
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeGreaterThan(65_536);
    const result = await app.inject({
      method: 'POST', url: `${prefix}/planner/projects`, payload,
      headers: { cookie: alice, 'idempotency-key': 'planner-graph-max-input' },
    });
    expect(result.statusCode, result.body).toBe(201);
    expect(result.json().project.revision.snapshot.room.wallGraph.walls).toHaveLength(127);
  });

  it('хранит исходный чертёж и выбранную страницу только в проекте владельца', async () => {
    const root = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const created = await app.inject({ method: 'POST', url: root, headers: { ...headers, 'idempotency-key': 'planner-source-owner' },
      payload: { name: 'Проект с исходным чертежом', room } });
    expect(created.statusCode).toBe(201);
    const { project } = created.json();
    const path = `${root}/${project.id}/sources`;
    const bytes = await sharp({ create: { channels: 3, width: 120, height: 75, background: '#dededb' } }).png().toBuffer();
    const boundary = 'pero-room-plan-source';
    const form = {
      method: 'POST' as const, url: path,
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nroom-plan\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="room.png"\r\nContent-Type: image/png\r\n\r\n`),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    };
    const oversized = Buffer.concat([Buffer.alloc(13 * 1024 * 1024, 0x78), Buffer.from('\r\n'), form.payload]);
    expect((await app.inject({ ...form, headers: { ...form.headers, 'content-length': String(oversized.length) },
      payload: oversized })).statusCode).toBe(413);
    const upload = await app.inject(form);
    expect(upload.statusCode, upload.body).toBe(201);
    const { source, rendition } = upload.json();
    expect(source).toMatchObject({ kind: 'room-plan', name: 'room.png', pageCount: 1, mimeType: 'image/png', sha256: digest(bytes) });
    expect(rendition).toMatchObject({ sourceId: source.id, page: 1, widthPx: 120, heightPx: 75 });
    expect((await app.inject(form)).json()).toEqual({ source, rendition });
    expect((await app.inject({ url: path, headers })).json().sources).toEqual([source]);
    const download = await app.inject({ url: source.originalUrl, headers });
    expect(download.headers['content-disposition']).toContain('room.png');
    expect(download.rawPayload.equals(bytes)).toBe(true);
    expect((await app.inject({ url: source.originalUrl, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: rendition.previewUrl, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: rendition.previewUrl, headers })).headers['content-type']).toBe('image/png');
    expect((await app.inject({ method: 'POST', url: `${path}/${source.id}/renditions`, headers, payload: { page: 2 } })).statusCode).toBe(422);
    expect((await app.inject({ url: `${root}/${project.id}`, headers })).json().project.revision).toEqual(project.revision);
    const selected: { id: string; sourceId: string; page: number; kind: string; sha256: string }[] = [
      { id: rendition.id, sourceId: source.id, page: 1, kind: source.kind, sha256: source.sha256 },
    ];
    for (const purpose of ['furniture-diagram', 'reference']) {
      const variant = { ...form, payload: Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\n${purpose}\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="room.png"\r\nContent-Type: image/png\r\n\r\n`),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]) };
      const imported = await app.inject(variant);
      expect(imported.statusCode, imported.body).toBe(201);
      const added = imported.json();
      expect(added.source).toMatchObject({ kind: purpose, sha256: source.sha256 });
      expect(added.source.id).not.toBe(source.id);
      expect(added.rendition.sourceId).toBe(added.source.id);
      selected.push({ id: added.rendition.id, sourceId: added.source.id, page: 1, kind: purpose, sha256: added.source.sha256 });
    }
    const stored = await app.inject({ url: path, headers });
    expect(new Set(stored.json().sources.map((item: { kind: string }) => item.kind))).toEqual(new Set(['room-plan', 'furniture-diagram', 'reference']));
    const roomInput = { kind: 'rectangle', box: [100, 100, 900, 900], openings: [],
      width: { mm: 4200, quote: 'Длина задней стены 4200 мм' }, depth: { mm: 3000, quote: 'глубина комнаты 3000 мм' } };
    const furnitureInput = { kind: 'layout', rows: [{ wall: 'back', offset: { mm: 1500, quote: 'отступ слева 1500 мм' }, elevation: 0,
      height: { mm: 900, quote: 'высота модулей 900 мм' }, depth: { mm: 620, quote: 'глубина модулей 620 мм' },
      items: [{ name: 'Тумба с ящиками', family: 'drawers', width: { mm: 600, quote: 'ширина тумбы с ящиками 600 мм' } }] }],
    style: { category: 'wood', tone: 'light', material: 'Дуб', color: '#bc9a71' } };
    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(roomInput) });
    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(furnitureInput) });
    const projectPath = `${root}/${project.id}`;
    const proposal = await app.inject({ method: 'POST', url: projectPath + '/command-proposal', headers, payload: {
      profile: { model: 'deepseek-v4.1-flash-fast', effort: 'low' },
      baseRevisionId: project.revision.id, renditions: selected.map(item => item.id),
      instruction: 'Длина задней стены 4200 мм и глубина комнаты 3000 мм. Мебель вдоль задней стены, отступ слева 1500 мм. ' +
        'Ширина тумбы с ящиками 600 мм. Высота модулей 900 мм и глубина модулей 620 мм. Подбери фасады по референсу.',
    } });
    expect(proposal.statusCode, proposal.body).toBe(200);
    expect(proposal.json().kind, proposal.body).toBe('proposal');
    const previewPath = `${projectPath}/proposals/${proposal.json().id}`;
    expect(callPlannerModel.mock.calls.map(([call]) => call.outputValidator?.operation)).toEqual(['planner_room_plan', 'planner_furniture_plan']);
    for (const [call] of callPlannerModel.mock.calls)
      expect(call).toMatchObject({goProfile:{model:'deepseek-v4.1-flash-fast',effort:'low'},deadline:Infinity});
    const invalidProfile = await app.inject({method:'POST',url:projectPath+'/command-proposal',headers,payload:{
      baseRevisionId:project.revision.id,instruction:'Комната',profile:{model:'arbitrary', effort:'max'},
    }});
    expect(invalidProfile.statusCode).toBe(422);
    expect(callPlannerModel).toHaveBeenCalledTimes(2);
    expect((await app.inject({ url: projectPath, headers })).json().project.revision).toEqual(project.revision);
    const applied = await app.inject({ method: 'POST', url: previewPath + '/apply',
      headers: { ...headers, 'idempotency-key': 'planner-source-all-roles' }, payload: {} });
    expect(applied.statusCode, applied.body).toBe(201);
    const revision = applied.json().project.revision;
    expect(revision.snapshot.room).toMatchObject({ widthMm: 4200, depthMm: 3000 });
    expect(revision.snapshot.blocks[0]).toMatchObject({ templateId: 'base-drawers', wall: 'back', offsetMm: 1500,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 } });
    expect(revision.snapshot.appearance).toHaveLength(3);
    expect(revision.snapshot.sourceInputs).toEqual(selected.map(item => ({ sourceId: item.sourceId, renditionId: item.id,
      page: item.page, kind: item.kind, sourceSha256: item.sha256 })));
  });

  it('готовит точный 3D-предпросмотр команды ИИ и применяет его одной редакцией', async () => {
    const root = `${prefix}/planner/projects`;
    const owner = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const cabinet = { id: 'cabinet-one', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'back', offsetMm: 700, elevationMm: 0 };
    const initialRequest = await app.inject({ method: 'POST', url: root, headers: { ...owner, 'idempotency-key': 'planner-command-preview' },
      payload: { name: 'Проект для новой команды', room, blocks: [cabinet] } });
    expect(initialRequest.statusCode, initialRequest.body).toBe(201);
    const { project } = initialRequest.json();
    const baseId = project.revision.id;
    const address = `${root}/${project.id}`;
    callPlannerModel.mockImplementationOnce(async () => ({ role: 'assistant', content: JSON.stringify({
      kind: 'commands', commands: [{ op: 'room', heightMm: 2750 }],
    }) }));
    const proposed = await app.inject({ method: 'POST', url: address + '/command-proposal', headers: owner,
      payload: { baseRevisionId: baseId, instruction: 'Повысь потолок до 2750 мм.' } });
    expect(proposed.statusCode, proposed.body).toBe(200);
    const proposal = proposed.json();
    expect(proposal).toMatchObject({ kind: 'proposal', baseRevisionId: baseId });
    expect(proposal.summary.length).toBeGreaterThan(0);
    const previewRoute = `${address}/proposals/${proposal.id}`;
    const preview = await app.inject({ url: previewRoute + '/glb', headers: owner });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.rawPayload.subarray(0, 4).toString()).toBe('glTF');
    expect((await app.inject({ url: previewRoute + '/scene', headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: address, headers: owner })).json().project.revision).toEqual(project.revision);
    const mutation = { method: 'POST' as const, url: previewRoute + '/apply',
      headers: { ...owner, 'idempotency-key': 'planner-command-apply' }, payload: {} };
    const applied = await app.inject(mutation);
    expect(applied.statusCode, applied.body).toBe(201);
    const result = applied.json().project.revision;
    expect(result.id).not.toBe(baseId);
    expect(result.snapshot.room.heightMm).toBe(2750);
    expect(result.snapshot.blocks).toEqual([cabinet]);
    expect((await app.inject(mutation)).json().project.revision.id).toBe(result.id);
    const asset = await app.inject({ url: `${address}/revisions/${result.id}/glb`, headers: owner });
    expect(asset.rawPayload.equals(preview.rawPayload)).toBe(true);
    expect((await app.inject({ ...mutation, headers: { ...owner, 'idempotency-key': 'planner-command-stale-apply' } })).statusCode).toBe(409);
  });

  it('ограничивает время HTTP-предложения при зависшем вызове и освобождает владельца', async () => {
    const root = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const created = await app.inject({ method: 'POST', url: root, headers: { ...headers, 'idempotency-key': 'planner-command-deadline' },
      payload: { name: 'Проект для проверки срока ИИ', room } });
    expect(created.statusCode, created.body).toBe(201);
    const { project } = created.json();
    const address = `${root}/${project.id}`;
    const request = { method: 'POST' as const, url: address + '/command-proposal', headers,
      payload: { baseRevisionId: project.revision.id, instruction: 'Повысь потолок.' } };
    const answer = (heightMm: number) => ({ role: 'assistant' as const, content: JSON.stringify({
      kind: 'commands', commands: [{ op: 'room', heightMm }],
    }) });
    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const stalled = Promise.withResolvers<Awaited<ReturnType<typeof callModel>>>();
    const retried = Promise.withResolvers<void>();
    const retryAnswer = Promise.withResolvers<Awaited<ReturnType<typeof callModel>>>();
    const remember = vi.spyOn(CadPlannerProposals.prototype, 'remember');
    callPlannerModel.mockImplementationOnce(call => { entered.resolve(call.signal); return stalled.promise; });
    callPlannerModel.mockImplementationOnce(() => { retried.resolve(); return retryAnswer.promise; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answered = false;
    const pending = app.inject(request).then(response => { answered = true; return response; });
    let retry: typeof pending | undefined;
    try {
      const signal = await Promise.race([entered.promise, pause(5_000, undefined, { ref: false })]);
      expect(signal).toBeDefined();
      expect((await app.inject(request)).statusCode).toBe(429);
      await vi.advanceTimersByTimeAsync(279_999);
      expect(answered).toBe(false);
      expect(signal?.aborted).toBe(false);
      callPlannerModel.mock.calls.at(-1)?.[0].onModelActivity?.();
      await vi.advanceTimersByTimeAsync(279_999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const expired = await Promise.race([pending, pause(1_000, undefined, { ref: false })]);
      expect(expired?.statusCode).toBe(504);
      expect(expired?.json()).toEqual({ error: 'ИИ не ответил вовремя. Повторите запрос.' });
      expect(signal?.aborted).toBe(true);

      retry = app.inject(request);
      const started = await Promise.race([retried.promise.then(() => true), pause(5_000, false, { ref: false })]);
      expect(started).toBe(true);
      stalled.resolve(answer(2750));
      await pause(0);
      expect(remember).not.toHaveBeenCalled();
      expect((await app.inject(request)).statusCode).toBe(429);

      retryAnswer.resolve(answer(2800));
      const accepted = await retry;
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json()).toMatchObject({ kind: 'proposal', baseRevisionId: project.revision.id });
      expect(remember).toHaveBeenCalledTimes(1);
      expect((await app.inject({ url: address, headers })).json().project.revision).toEqual(project.revision);
    } finally {
      stalled.resolve(answer(2750));
      retryAnswer.resolve(answer(2800));
      await Promise.allSettled([pending, retry]);
      vi.useRealTimers();
      remember.mockRestore();
    }
  });

  it('поставляет расширенный параметрический каталог и редактируемый шкаф на косой стене', async () => {
    const catalogue = `${prefix}/planner/catalog`;
    const headers = { cookie: alice };
    const response = await app.inject({ url: catalogue, headers });
    expect(response.statusCode).toBe(200);
    const templates = response.json().templates as { id: string; version: number; group: string;
      defaults: { widthMm: number; heightMm: number; depthMm: number }; max: { widthMm: number } }[];
    expect(templates.length).toBeGreaterThanOrEqual(36);
    expect(new Set(templates.map(item => `${item.id}@${item.version}`)).size).toBe(templates.length);
    expect(new Set(templates.map(item => item.group))).toEqual(new Set([
      'lower', 'upper', 'tall', 'filler', 'wardrobes', 'dressers', 'shelves', 'hallway',
    ]));
    const mirror = templates.find(item => item.id === 'wardrobe-mirror')!;
    const widths = { first: mirror.defaults.widthMm, edited: Math.min(mirror.defaults.widthMm + 100, mirror.max.widthMm) };
    expect(widths.edited).toBeGreaterThan(widths.first);
    const demo = await app.inject({ url: `${catalogue}/${mirror.id}/${mirror.version}/scene?widthMm=${widths.edited}`, headers });
    expect(demo.statusCode, demo.body).toBe(200);
    const demoScene: Scene = demo.json();
    expect(demoScene.bounds.max[0] - demoScene.bounds.min[0]).toBeCloseTo(widths.edited);
    expect(demoScene.motions?.length).toBeGreaterThan(0);
    expect(demoScene.materials.some(material => (material.baseMaterialId ?? material.id) === 'front-mirror-silver-4')).toBe(true);
    verifyGlbParts((await app.inject({ url: `${catalogue}/${mirror.id}/${mirror.version}/glb?widthMm=${widths.edited}`, headers })).rawPayload,
      demoScene);

    const vertices = [[0, 3200], [5200, 3200], [2800, 0], [0, 0]].map(([xMm, zMm], index) => ({ id: 'v-' + index, xMm, zMm }));
    const walls = ['north', 'diagonal', 'south', 'west'].map((id, index) => ({ id, startVertexId: vertices[index].id,
      endVertexId: vertices[(index + 1) % vertices.length].id }));
    const room = { widthMm: 5200, depthMm: 3200, heightMm: 2800, wallThicknessMm: 100, openings: [], wallGraph: { vertices, walls } };
    const wardrobe = { id: 'wardrobe', templateId: mirror.id, templateVersion: mirror.version, dimensions: mirror.defaults,
      wall: 'diagonal', offsetMm: 1050, elevationMm: 0 };
    const kitchen = { id: 'kitchen', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'north', offsetMm: 300, elevationMm: 0 };
    const route = `${prefix}/planner/projects`;
    const created = await app.inject({ method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-catalogue-native-37' },
      payload: { name: 'Шкаф и кухня на косых стенах', room, blocks: [wardrobe, kitchen] } });
    expect(created.statusCode, created.body).toBe(201);
    const { project } = created.json();
    const old = project.revision;
    const url = `${route}/${project.id}`;
    const edited = { ...wardrobe, dimensions: { ...wardrobe.dimensions, widthMm: widths.edited } };
    const saved = await app.inject({ method: 'POST', url: url + '/revisions', headers: { ...headers, 'idempotency-key': 'planner-catalogue-native-resize' },
      payload: { baseRevisionId: old.id, room, blocks: [edited, kitchen] } });
    expect(saved.statusCode, saved.body).toBe(201);
    const revision = saved.json().project.revision;
    expect(revision.snapshot.blocks).toEqual([edited, kitchen]);
    const asset = `${url}/revisions/${revision.id}`;
    const scene: Scene = (await app.inject({ url: asset + '/scene', headers })).json();
    const original: Scene = (await app.inject({ url: `${url}/revisions/${old.id}/scene`, headers })).json();
    expect(scene.panels.filter(part => part.moduleId === kitchen.id)).toEqual(original.panels.filter(part => part.moduleId === kitchen.id));
    const parts = scene.panels.filter(part => part.moduleId === wardrobe.id);
    expect(parts.length).toBeGreaterThan(4);
    expect(scene.groups?.some(group => group.moduleId === wardrobe.id)).toBe(true);
    expect(parts.some(part => part.frame?.thickness === 16 && Math.abs(part.frame.rotation[1]) > .05)).toBe(true);
    verifyGlbParts((await app.inject({ url: asset + '/glb', headers })).rawPayload, scene);
    const native = await app.inject({ url: asset + '/b3d', headers });
    expect(native.statusCode, native.statusCode === 200 ? undefined : native.body).toBe(200);
    const extracted = readNativeArtifact(native.rawPayload);
    expect(parts.every(part => extracted.get(part.id)?.kind === 'panel')).toBe(true);
    expect([...extracted.keys()].every(id => !id.startsWith('room-context'))).toBe(true);
  });

  it('публикует лицензированный каталог и сохраняет модель интерьера в неизменяемом обзоре', async () => {
    const catalogue = `${prefix}/planner/interior-catalog`;
    const headers = { cookie: alice };
    expect((await app.inject({ url: catalogue })).statusCode).toBe(401);
    const listing = await app.inject({ url: catalogue, headers });
    expect(listing.statusCode, listing.body).toBe(200);
    const items = listing.json().items as {
      id: string; version: string; name: string; category: string; kind: string; sha256: string;
      dimensions: { widthMm: number; heightMm: number; depthMm: number };
      credit: { author: string; sourceUrl: string; license: string };
    }[];
    expect(items.length).toBeGreaterThan(500);
    expect(new Set(items.map(item => item.id)).size).toBe(items.length);
    expect(new Set(items.map(item => item.category)).size).toBeGreaterThanOrEqual(7);
    const model = items.find(item => item.kind === 'object' && item.dimensions.widthMm <= 1000 &&
      item.dimensions.depthMm <= 700 && item.dimensions.heightMm <= 1100)!;
    expect(model.credit.author).toBeTruthy();
    expect(model.credit.sourceUrl).toMatch(/^https:\/\//u);
    expect(model.sha256).toMatch(/^[a-f0-9]{64}$/u);
    const preview = await app.inject({ url: `${catalogue}/${model.version}/${model.id}/glb`, headers });
    expect(preview.statusCode).toBe(200);
    expect(preview.rawPayload.subarray(0, 4).toString()).toBe('glTF');
    const thumbnail = await app.inject({ url: `${catalogue}/${model.version}/${model.id}/thumb`, headers });
    expect(thumbnail.headers['content-type']).toBe('image/webp');
    expect(thumbnail.rawPayload.subarray(8, 12).toString()).toBe('WEBP');

    const route = `${prefix}/planner/projects`;
    const room = { widthMm: 4000, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const asset = { ...model, dimensions: { ...model.dimensions, widthMm: 1 } };
    const item = { id: 'catalogue-chair', asset, anchor: { kind: 'floor', xMm: 1800, zMm: 1200, elevationMm: 0, yawDegrees: 30 } };
    const created = await app.inject({ method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-catalogue-floor' },
      payload: { name: 'Интерьер с открытой моделью', room, catalogItems: [item] } });
    expect(created.statusCode, created.body).toBe(201);
    const { project } = created.json();
    const revision = project.revision;
    expect(revision.snapshot.catalogItems[0].asset.dimensions).toEqual(model.dimensions);
    const ownerScene = await app.inject({ url: `${route}/${project.id}/revisions/${revision.id}/scene`, headers });
    expect(ownerScene.json().previewParts[0]).toMatchObject({ name: model.name, id: 'room-context/catalog/catalogue-chair/part',
      appearanceEditable: false });
    const ownerModel = await app.inject({ url: `${route}/${project.id}/revisions/${revision.id}/glb`, headers });
    expect(ownerModel.rawPayload.subarray(0, 4).toString()).toBe('glTF');
    expect(ownerModel.rawPayload.includes(Buffer.from(model.credit.sourceUrl))).toBe(true);
    expect((await app.inject({ url: `${route}/${project.id}/revisions/${revision.id}/b3d`, headers })).statusCode).toBe(409);
    const ownerReview = `${prefix}/projects/${project.id}/review`;
    const published = await app.inject({ method: 'POST', url: ownerReview, headers, payload: { revisionId: revision.id, allowComments: true } });
    expect(published.statusCode, published.body).toBe(201);
    const { token, review } = published.json();
    const guest = { authorization: `Bearer ${token}`, 'x-pero-review-id': review.id };
    const guestModel = await app.inject({ url: `${prefix}/review/glb`, headers: guest });
    expect(guestModel.rawPayload.equals(ownerModel.rawPayload)).toBe(true);
    const matching = (await app.inject({ url: `${prefix}/review/scene`, headers: guest })).json();
    expect(matching.groups.find((group: { properties?: { catalogItemId?: string } }) => group.properties?.catalogItemId === item.id)
      .properties).toMatchObject(model.credit);
    const revised = await app.inject({ method: 'POST', url: `${route}/${project.id}/revisions`,
      headers: { ...headers, 'idempotency-key': 'planner-catalogue-retained' },
      payload: { baseRevisionId: revision.id, room: { ...room, widthMm: 4100 } } });
    expect(revised.statusCode, revised.body).toBe(201);
    expect(revised.json().project.revision.snapshot.catalogItems).toEqual(revision.snapshot.catalogItems);
    expect((await app.inject({ url: `${prefix}/review/glb`, headers: guest })).rawPayload.equals(ownerModel.rawPayload)).toBe(true);
    expect((await app.inject({ method: 'DELETE', url: `${ownerReview}/${review.id}`, headers })).statusCode).toBe(204);
    expect((await app.inject({ url: `${prefix}/review/glb`, headers: guest })).statusCode).toBe(404);
  });

  it('сохраняет перенесённые проёмы и мебель на произвольных стенах и выдаёт мебельный B3D', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const wallGraph = {
      vertices: [
        { id: 'a', xMm: 0, zMm: 2400 }, { id: 'b', xMm: 4000, zMm: 2400 },
        { id: 'c', xMm: 2200, zMm: 0 }, { id: 'd', xMm: 0, zMm: 0 },
      ],
      walls: [
        { id: 'north', startVertexId: 'a', endVertexId: 'b' }, { id: 'diagonal', startVertexId: 'b', endVertexId: 'c' },
        { id: 'south', startVertexId: 'c', endVertexId: 'd' }, { id: 'west', startVertexId: 'd', endVertexId: 'a' },
      ],
    };
    const window = { id: 'window', wall: 'north', kind: 'window', offsetMm: 300, widthMm: 1100, bottomMm: 950, heightMm: 1100 };
    const door = { id: 'door', wall: 'south', kind: 'door', offsetMm: 200, widthMm: 800, bottomMm: 0, heightMm: 2100 };
    const room = { widthMm: 4000, depthMm: 2400, heightMm: 2600, wallThicknessMm: 100, wallGraph, openings: [window, door] };
    const block = { id: 'cabinet', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'north', offsetMm: 900, elevationMm: 0 };
    const response = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-modelled-openings' },
      payload: { name: 'Проёмы и шкаф на косой стене', room, blocks: [block] },
    });
    expect(response.statusCode, response.body).toBe(201);
    const { project } = response.json();
    const path = `${route}/${project.id}`;
    const initial = project.revision.id;
    const movedWindow = { ...window, wall: 'diagonal' };
    const movedDoor = { ...door, wall: 'west' };
    const movedBlock = { ...block, wall: 'diagonal' };
    const save = (baseRevisionId: string, openings: typeof room.openings, key: string) => app.inject({
      method: 'POST', url: path + '/revisions', headers: { ...headers, 'idempotency-key': key },
      payload: { baseRevisionId, room: { ...room, openings }, blocks: [movedBlock] },
    });
    const moved = await save(initial, [movedWindow, movedDoor], 'planner-moved-openings');
    expect(moved.statusCode, moved.body).toBe(201);
    const revision = moved.json().project.revision;
    expect(revision.snapshot.room.openings).toEqual([movedWindow, movedDoor]);
    expect(revision.snapshot.blocks).toEqual([movedBlock]);
    const sceneUrl = `${path}/revisions/${revision.id}`;
    const current: Scene = (await app.inject({ url: sceneUrl + '/scene', headers })).json();
    const prior: Scene = (await app.inject({ url: `${path}/revisions/${initial}/scene`, headers })).json();
    const glass = current.solids!.find(part => part.role === 'room-window-glass')!;
    expect(glass.id).toBe(prior.solids!.find(part => part.role === 'room-window-glass')?.id);
    expect(glass.frame.rotation).not.toEqual(prior.solids!.find(part => part.role === 'room-window-glass')?.frame.rotation);
    expect(current.groups?.find(group => group.properties?.openingId === 'door')?.parentId).toBe('room-context/west');
    expect(current.panels.find(part => part.id === 'cabinet/side-l')?.frame?.thickness).toBe(16);
    verifyGlbParts((await app.inject({ url: sceneUrl + '/glb', headers })).rawPayload, current);
    const b3d = await app.inject({ url: sceneUrl + '/b3d', headers });
    expect(b3d.statusCode, b3d.statusCode === 200 ? undefined : b3d.body).toBe(200);
    const native = readNativeArtifact(b3d.rawPayload);
    expect(native.has('cabinet/side-l')).toBe(true);
    expect([...native.keys()].every(id => id.startsWith('cabinet/'))).toBe(true);

    const collision = await save(revision.id, [movedWindow, { ...movedDoor, wall: 'diagonal', offsetMm: 1460 }], 'planner-door-overlap');
    expect(collision.statusCode).toBe(422);
    expect(collision.body).toMatch(/перекрывает проём/u);
    expect((await app.inject({ url: path, headers })).json().project.revision.id).toBe(revision.id);
  });

  it('сохраняет размеры помещения, проёмы и неизменяемые редакции с доступом владельца', async () => {
    const route = `${prefix}/planner/projects`;
    const room = {
      widthMm: 3600, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100,
      openings: [
        { id: 'door', kind: 'door', wall: 'front', offsetMm: 300, widthMm: 900, bottomMm: 0, heightMm: 2100 },
        { id: 'window', kind: 'window', wall: 'back', offsetMm: 1200, widthMm: 900, bottomMm: 900, heightMm: 1100 },
      ],
    };
    const creating = {
      method: 'POST' as const, url: route,
      headers: { cookie: alice, 'idempotency-key': 'planner-room-first' },
      payload: { name: 'Контрольное помещение', room },
    };
    const result = await app.inject(creating);
    expect(result.statusCode, result.body).toBe(201);
    const project = result.json().project;
    expect(project.kind).toBe('planner');
    expect(project.revision.snapshot).toEqual({ schemaVersion: 1, room });
    expect((await app.inject(creating)).json().project.id).toBe(project.id);
    const address = `${route}/${project.id}`;
    const oldRevision = project.revision.id;
    const asset = `${address}/revisions/${oldRevision}`;
    const ownHeaders = { cookie: alice };
    expect((await app.inject({ url: address, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: asset + '/glb', headers: { cookie: bob } })).statusCode).toBe(404);
    const view = await app.inject({ url: asset + '/scene', headers: ownHeaders });
    expect(view.statusCode).toBe(200);
    const scene: Scene = view.json();
    expect(scene.panels.length).toBeGreaterThan(5);
    expect(scene.panels.every(panel => panel.moduleId === 'room-context')).toBe(true);
    function occupies(point: [number, number, number]) {
      return scene.panels.some(panel =>
        point.every((coordinate, axis) => coordinate > panel.min[axis] && coordinate < panel.max[axis]));
    }
    expect(occupies([2850, 1000, -50])).toBe(false);
    expect(occupies([1400, 1200, 2850])).toBe(false);
    expect(occupies([400, 1200, 2850])).toBe(true);
    const glb = await app.inject({ url: asset + '/glb', headers: ownHeaders });
    expect(glb.rawPayload.subarray(0, 4).toString()).toBe('glTF');

    const update = (key: string, value: unknown, baseRevisionId = oldRevision) => app.inject({
      method: 'POST', url: address + '/revisions', headers: { ...ownHeaders, 'idempotency-key': key },
      payload: { room: value, baseRevisionId },
    });
    const overlap = { ...room, openings: [...room.openings, { ...room.openings[0], id: 'overlap', offsetMm: 350 }] };
    expect((await update('invalid-overlap', overlap)).statusCode).toBe(422);
    const resized = { ...room, widthMm: 3900 };
    const changed = await update('resized-room', resized);
    expect(changed.statusCode, changed.body).toBe(201);
    const revision = changed.json().project.revision;
    expect(revision.snapshot.room.widthMm).toBe(3900);
    expect(revision.id).not.toBe(oldRevision);
    expect((await update('resized-room', resized)).json().project.revision.id).toBe(revision.id);
    expect((await update('stale-room', room)).statusCode).toBe(409);
    expect((await app.inject({ url: asset + '/glb', headers: ownHeaders })).rawPayload.equals(glb.rawPayload)).toBe(true);

    const legacy = await app.inject({ url: prefix + '/projects', headers: ownHeaders });
    expect(legacy.json().projects.some((item: { id: string }) => item.id === project.id)).toBe(false);
    const publish = await app.inject({
      method: 'POST', url: `${prefix}/projects/${project.id}/review`,
      headers: ownHeaders, payload: { revisionId: revision.id },
    });
    expect(publish.statusCode).toBe(404);
  });

  it('сохраняет семь исходных шаблонов и строит превью с заданными размерами', async () => {
    const route = `${prefix}/planner/catalog`;
    const headers = { cookie: alice };
    expect((await app.inject({ url: route })).statusCode).toBe(401);
    const list = await app.inject({ url: route, headers });
    expect(list.statusCode, list.body).toBe(200);
    const items = list.json().templates.slice(0, 7);
    expect(items.map((item: { id: string }) => item.id).sort()).toEqual([
      'appliance-base', 'base-door', 'base-drawers', 'corner-filler', 'sink-base', 'tall-pantry', 'wall-door',
    ]);
    expect(items.every((item: { version: number }) => item.version === 1)).toBe(true);
    const standard = await app.inject({ url: route + '/base-door/1/scene', headers });
    const resized = await app.inject({ url: route + '/base-door/1/scene?widthMm=800', headers });
    expect(resized.statusCode, resized.body).toBe(200);
    const before: Scene = standard.json();
    const after: Scene = resized.json();
    expect(after.bounds.max[0] - after.bounds.min[0]).toBe(800);
    expect(after.bounds.max[1] - after.bounds.min[1]).toBe(900);
    const beforeSide = before.panels.find(part => part.id.endsWith('/side-l'));
    const afterSide = after.panels.find(part => part.id.endsWith('/side-l'));
    expect(beforeSide).toBeDefined();
    expect(afterSide).toBeDefined();
    expect(afterSide!.id).toBe(beforeSide!.id);
    expect(beforeSide!.max[0] - beforeSide!.min[0]).toBe(16);
    expect(afterSide!.max[0] - afterSide!.min[0]).toBe(16);
    const model = await app.inject({ url: route + '/base-door/1/glb?widthMm=800', headers });
    expect(model.headers['content-type']).toContain('model/gltf-binary');
    expect(model.rawPayload.subarray(0, 4).toString()).toBe('glTF');
    expect((await app.inject({ url: route + '/base-door/2/scene', headers })).statusCode).toBe(404);
    expect((await app.inject({ url: route + '/base-door/1/scene?widthMm=20', headers })).statusCode).toBe(422);
    expect((await app.inject({ url: route + '/base-door/1/scene?widthMm=600.1234', headers })).statusCode).toBe(200);
  });

  it('собирает прямой ряд и Г-образную кухню из каталога, защищая проёмы и размеры', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100,
      openings: [{ id: 'win', kind: 'window', wall: 'back', offsetMm: 1200, widthMm: 900, bottomMm: 900, heightMm: 1100 }] };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'layout-create' },
      payload: { name: 'Проект кухни', room },
    });
    expect(created.statusCode).toBe(201);
    const project = created.json().project;
    const address = `${route}/${project.id}`;
    const lower = { widthMm: 600, heightMm: 900, depthMm: 620 };
    const first = { id: 'block-a', templateId: 'base-door', templateVersion: 1, dimensions: lower,
      wall: 'back', offsetMm: 2700, elevationMm: 0 };
    const second = { ...first, id: 'block-b', templateId: 'base-drawers', offsetMm: 3300 };
    const perpendicular = { ...first, id: 'block-c', wall: 'right', offsetMm: 620 };
    function revise(baseRevisionId: string, key: string, blocks?: readonly unknown[], widthMm = room.widthMm) {
      return app.inject({ method: 'POST', url: address + '/revisions', headers: { ...headers, 'idempotency-key': key },
        payload: { baseRevisionId, room: { ...room, widthMm }, ...(blocks !== undefined && { blocks }) } });
    }
    async function readScene(revision: string): Promise<Scene> {
      const response = await app.inject({ url: `${address}/revisions/${revision}/scene`, headers });
      expect(response.statusCode).toBe(200);
      return response.json();
    }

    const straight = await revise(project.revision.id, 'layout-direct', [first, second]);
    expect(straight.statusCode, straight.body).toBe(201);
    const direct = straight.json().project.revision;
    expect(direct.snapshot.blocks).toEqual([first, second]);
    const priorScene = await readScene(direct.id);
    expect(priorScene.panels.filter(part => part.role === 'countertop')).toHaveLength(1);
    const prohibited = await revise(direct.id, 'layout-collision', [first, second, { ...perpendicular, offsetMm: 619 }]);
    expect(prohibited.statusCode).toBe(422);
    const windowCabinet = { ...first, id: 'upper', templateId: 'wall-door', elevationMm: 1300,
      offsetMm: 1300, dimensions: { widthMm: 600, heightMm: 720, depthMm: 340 } };
    expect((await revise(direct.id, 'layout-opening', [first, second, windowCabinet])).statusCode).toBe(422);

    const assembled = await revise(direct.id, 'layout-corner', [first, second, perpendicular]);
    expect(assembled.statusCode, assembled.body).toBe(201);
    const corner = assembled.json().project.revision;
    const cornerScene = await readScene(corner.id);
    expect(cornerScene.panels.filter(part => part.role === 'countertop')).toHaveLength(2);
    expect(cornerScene.modules.some(module => module.id === 'room-context')).toBe(true);
    const resized = { ...first, offsetMm: 2500, dimensions: { ...lower, widthMm: 800 } };
    const changed = await revise(corner.id, 'layout-resize', [resized, second, perpendicular]);
    expect(changed.statusCode, changed.body).toBe(201);
    const revision = changed.json().project.revision;
    const after = await readScene(revision.id);
    const neighbor = (scene: Scene) => scene.panels.filter(panel => panel.moduleId === second.id);
    expect(neighbor(after)).toEqual(neighbor(cornerScene));
    const side = after.panels.find(panel => panel.id === 'block-a/side-l');
    expect(side!.max[0] - side!.min[0]).toBe(16);
    const inherited = await revise(revision.id, 'layout-room-only', undefined, 4100);
    expect(inherited.statusCode, inherited.body).toBe(201);
    expect(inherited.json().project.revision.snapshot.blocks).toEqual([resized, second, perpendicular]);
    const replay = await revise(direct.id, 'layout-corner', [first, second, perpendicular]);
    expect(replay.statusCode).toBe(201);
    expect(replay.json().project.revision.id).toBe(inherited.json().project.revision.id);
  });

  it('принимает пределы числа проёмов и блоков в одном запросе', async () => {
    const room = {
      widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100,
      openings: Array.from({ length: 64 }, (_, n) => ({
        id: 'я'.repeat(120) + n, kind: 'window', wall: 'front', offsetMm: n * 60, widthMm: 50, bottomMm: 900, heightMm: 400,
      })),
    };
    const blocks = Array.from({ length: 80 }, (_, n) => ({
      id: 'filler-' + n, templateId: 'corner-filler', templateVersion: 1,
      dimensions: { widthMm: 30, heightMm: 750, depthMm: 18 }, wall: 'back', offsetMm: n * 35, elevationMm: 0,
    }));
    const response = await app.inject({
      method: 'POST', url: prefix + '/planner/projects', headers: { cookie: alice, 'idempotency-key': 'planner-large-input' },
      payload: { name: 'Проект с длинными именами проёмов', room, blocks },
    });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().project.revision.snapshot.blocks).toHaveLength(80);
  });

  it('выдаёт владельцу проверенный B3D мебели выбранной редакции без стен и пола', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const dimensions = { widthMm: 600, heightMm: 900, depthMm: 620 };
    const standard = { id: 'cabinet-one', templateId: 'base-door', templateVersion: 1, dimensions,
      wall: 'back', offsetMm: 3300, elevationMm: 0 };
    const corner = { ...standard, id: 'cabinet-two', wall: 'right', offsetMm: 620 };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'native-layout' },
      payload: { name: 'Кухня для БАЗИС', room, blocks: [standard, corner] },
    });
    expect(created.statusCode).toBe(201);
    const project = created.json().project;
    const asset = `${route}/${project.id}/revisions/${project.revision.id}`;
    const denied = await app.inject({ url: asset + '/b3d', headers: { cookie: bob } });
    expect(denied.statusCode).toBe(404);
    const before = nativeExportCount();
    const [result, concurrent] = await Promise.all([
      app.inject({ url: asset + '/b3d', headers }), app.inject({ url: asset + '/b3d', headers }),
    ]);
    expect(result.statusCode, result.statusCode === 200 ? undefined : result.body).toBe(200);
    expect(concurrent.rawPayload.equals(result.rawPayload)).toBe(true);
    expect(nativeExportCount() - before).toBe(1);
    expect((await app.inject({ method: 'HEAD', url: asset + '/b3d', headers })).statusCode).toBe(404);
    expect(result.headers['content-disposition']).toContain('.b3d');
    expect(result.headers['cache-control']).toContain('no-store');
    const native = readNativeArtifact(result.rawPayload);
    const source: Scene = (await app.inject({ url: asset + '/scene', headers })).json();
    const parts = [...source.panels, ...(source.solids ?? [])].filter(part => part.moduleId !== 'room-context');
    expect([...native.keys()].sort()).toEqual(parts.map(part => part.id).sort());
    expect(parts.length).toBeGreaterThan(10);
    expect((await app.inject({ url: asset + '/b3d', headers })).rawPayload.equals(result.rawPayload)).toBe(true);
    const empty = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'native-empty' },
      payload: { name: 'Пустая комната', room },
    });
    const draft = empty.json().project;
    expect((await app.inject({ url: `${route}/${draft.id}/revisions/${draft.revision.id}/b3d`, headers })).statusCode).toBe(409);
  });

  it('публикует кухню и переносит согласованный декор в новую редакцию мебели', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const block = { id: 'approval-cabinet', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'back', offsetMm: 3300, elevationMm: 0 };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-approval-project' },
      payload: { name: 'Кухня на согласование', room, blocks: [block] },
    });
    expect(created.statusCode).toBe(201);
    const project = created.json().project;
    const baseRevisionId = project.revision.id;
    const address = `${route}/${project.id}`;
    const priorUrl = `${address}/revisions/${baseRevisionId}`;
    const share = `${prefix}/projects/${project.id}/review`;
    const historyUrl = address + '/reviewed-revisions';
    expect((await app.inject({ url: historyUrl, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ url: historyUrl, headers })).json()).toEqual({ revisions: [] });
    const response = await app.inject({
      method: 'POST', url: share, headers,
      payload: { revisionId: baseRevisionId, allowAppearance: true, allowComments: true },
    });
    expect(response.statusCode, response.body).toBe(201);
    const { review, token } = response.json();
    const guest = { authorization: `Bearer ${token}`, 'x-pero-review-id': review.id };
    const guestPath = `${prefix}/review`;
    const original: Scene = (await app.inject({ url: guestPath + '/scene', headers: guest })).json();
    const front = original.panels.find(part => part.moduleId === block.id &&
      original.materials.some(material => material.id === part.materialId && material.kind === 'front'))!;
    expect(front).toBeDefined();
    const decor = defaultDecorCatalog().page({ limit: 1 }).items[0];
    const changed = await app.inject({
      method: 'POST', url: guestPath + '/appearance', headers: guest, payload: { partId: front.id, decorId: decor.id },
    });
    expect(changed.statusCode).toBe(200);
    const version = changed.json().version;
    expect((await app.inject({ url: priorUrl + '/review-appearance', headers: { cookie: bob } })).statusCode).toBe(404);
    const choices = await app.inject({ url: priorUrl + '/review-appearance', headers });
    expect(choices.json()).toEqual({ appearance: { reviewId: review.id, revisionId: baseRevisionId,
      appearanceVersion: version,
      overrides: [{ partId: front.id, decorId: decor.id, decorName: decor.name, decorCode: decor.code }] } });

    const transfer = (key: string, appearanceVersion = version) => app.inject({
      method: 'POST', url: address + '/review-appearance', headers: { ...headers, 'idempotency-key': key },
      payload: { baseRevisionId, reviewId: review.id, appearanceVersion },
    });
    expect((await transfer('stale-decor-transfer', version - 1)).statusCode).toBe(409);
    const saved = await transfer('real-decor-transfer');
    expect(saved.statusCode, saved.body).toBe(201);
    const adopted = saved.json().project.revision;
    expect(adopted.id).not.toBe(baseRevisionId);
    expect(adopted.snapshot.appearance).toEqual([{ partId: front.id, decorId: decor.id }]);
    expect((await transfer('real-decor-transfer')).json().project.revision.id).toBe(adopted.id);
    expect((await transfer('old-revision-transfer')).statusCode).toBe(409);

    const newerUrl = `${address}/revisions/${adopted.id}`;
    const edited: Scene = (await app.inject({ url: newerUrl + '/scene', headers })).json();
    const updated = edited.panels.find(part => part.id === front.id)!;
    const material = edited.materials.find(entry => entry.id === updated.materialId);
    expect(material).toMatchObject({ baseMaterialId: front.materialId, texture: { image: decor.id } });
    expect({ ...updated, materialId: front.materialId }).toEqual(front);
    expect(edited.panels.filter(part => part.id !== front.id)).toEqual(original.panels.filter(part => part.id !== front.id));
    expect((await app.inject({ url: guestPath + '/scene', headers: guest })).json()).toEqual(original);
    const b3d = await app.inject({ url: newerUrl + '/b3d', headers });
    expect(b3d.statusCode).toBe(200);
    expect(readNativeArtifact(b3d.rawPayload).get(front.id)?.properties.get('PERO_TEXTURE_IMAGE')).toBe(decor.id);

    expect((await app.inject({ method: 'DELETE', url: share + '/' + review.id, headers })).statusCode).toBe(204);
    expect((await app.inject({ url: guestPath, headers: guest })).statusCode).toBe(404);
    expect((await app.inject({ url: priorUrl + '/review-appearance', headers })).json()).toEqual(choices.json());
    expect((await app.inject({ url: historyUrl, headers })).json()).toEqual({
      revisions: [{ id: baseRevisionId, number: 1, createdAt: project.revision.createdAt }],
    });
    const resized = await app.inject({
      method: 'POST', url: address + '/revisions', headers: { ...headers, 'idempotency-key': 'adopted-layout-resize' },
      payload: { baseRevisionId: adopted.id, room,
        blocks: [{ ...block, offsetMm: 3250, dimensions: { ...block.dimensions, widthMm: 650 } }] },
    });
    expect(resized.statusCode, resized.body).toBe(201);
    const resizedRevision = resized.json().project.revision;
    expect(resizedRevision.snapshot.appearance).toEqual(adopted.snapshot.appearance);
    const resizedScene: Scene = (await app.inject({ url: `${address}/revisions/${resizedRevision.id}/scene`, headers })).json();
    const resizedFront = resizedScene.panels.find(part => part.id === front.id);
    expect(resizedScene.materials.find(part => part.id === resizedFront?.materialId)?.texture?.image).toBe(decor.id);
  });

  it('сохраняет и сбрасывает декор владельца мебели из конструктора с отдельной выгрузкой B3D', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const block = { id: 'cabinet-owner-decor', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'back', offsetMm: 400, elevationMm: 0 };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-owner-appearance-project' },
      payload: { name: 'Шкаф с декором владельца', room, blocks: [block] },
    });
    expect(created.statusCode).toBe(201);
    const project = created.json().project;
    const address = `${route}/${project.id}`;
    const from = project.revision.id;
    const revisionPath = (revisionId: string) => `${address}/revisions/${revisionId}`;
    const readScene = async (revisionId: string): Promise<Scene> =>
      (await app.inject({ url: revisionPath(revisionId) + '/scene', headers })).json();
    const original = await readScene(from);
    const front = original.panels.find(part => part.moduleId === block.id &&
      original.materials.some(material => material.id === part.materialId && material.kind === 'front'));
    expect(front).toBeDefined();
    const decor = defaultDecorCatalog().page({ limit: 1 }).items[0];
    const save = (baseRevisionId: string, decorId: string | null, key: string, cookie = alice) => app.inject({
      method: 'POST', url: address + '/appearance', headers: { cookie, 'idempotency-key': key },
      payload: { baseRevisionId, changes: [{ partId: front!.id, decorId }] },
    });
    expect((await save(from, decor.id, 'planner-owner-foreign', bob)).statusCode).toBe(404);
    const styled = await save(from, decor.id, 'planner-owner-style');
    expect(styled.statusCode, styled.body).toBe(201);
    const revision = styled.json().project.revision;
    expect(revision.snapshot.appearance).toEqual([{ partId: front!.id, decorId: decor.id }]);
    expect((await save(from, decor.id, 'planner-owner-style')).json().project.revision.id).toBe(revision.id);
    expect((await save(from, decor.id, 'planner-owner-stale')).statusCode).toBe(409);
    const scene = await readScene(revision.id);
    const changed = scene.panels.find(part => part.id === front!.id)!;
    expect({ ...changed, materialId: front!.materialId }).toEqual(front);
    expect(scene.panels.filter(part => part.id !== changed.id)).toEqual(original.panels.filter(part => part.id !== changed.id));
    expect(scene.materials.find(material => material.id === changed.materialId)?.texture?.image).toBe(decor.id);
    expect(await readScene(from)).toEqual(original);
    const file = await app.inject({ url: revisionPath(revision.id) + '/b3d', headers });
    expect(file.statusCode).toBe(200);
    expect(readNativeArtifact(file.rawPayload).get(front!.id)?.properties.get('PERO_TEXTURE_IMAGE')).toBe(decor.id);
    const reset = await save(revision.id, null, 'planner-owner-reset');
    expect(reset.statusCode, reset.body).toBe(201);
    const resetRevision = reset.json().project.revision;
    expect(resetRevision.snapshot.appearance).toEqual([]);
    expect((await readScene(resetRevision.id)).panels).toEqual(original.panels);
  });

  it('проверяет предложение ИИ для выбранного шкафа и сохраняет его общей командой планировщика', async () => {
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = { widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };
    const block = { id: 'ai-target', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'back', offsetMm: 300, elevationMm: 0 };
    const neighbor = { ...block, id: 'ai-neighbor', templateId: 'base-drawers', offsetMm: 1150 };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-resize-project' },
      payload: { name: 'Шкаф и соседний блок', room, blocks: [block, neighbor] },
    });
    expect(created.statusCode).toBe(201);
    const { project: { id, revision } } = created.json();
    const projectPath = `${route}/${id}`;
    const address = projectPath + '/resize-proposal';
    const payload = { baseRevisionId: revision.id, blockId: block.id, instruction: 'Сделай его на 20 сантиметров шире' };
    const request = { method: 'POST' as const, url: address, payload };
    expect((await app.inject(request)).statusCode).toBe(401);
    expect((await app.inject({ ...request, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ ...request, headers, payload: { ...payload, blockId: 'missing' } })).statusCode).toBe(404);
    expect((await app.inject({ ...request, headers, payload: { ...payload, baseRevisionId: randomUUID() } })).statusCode).toBe(409);
    expect(callPlannerModel).not.toHaveBeenCalled();

    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: '{"kind":"resize","dimensions":{"widthMm":{"mode":"delta","mm":200}}}' });
    const result = await app.inject({ ...request, headers });
    expect(result.statusCode, result.body).toBe(200);
    const wider = { ...block, dimensions: { ...block.dimensions, widthMm: 800 } };
    expect(result.json()).toEqual({ proposal: { kind: 'resize', baseRevisionId: revision.id, blockId: block.id,
      before: block.dimensions, after: wider.dimensions, blocks: [wider, neighbor] } });
    expect((await app.inject({ url: projectPath, headers })).json().project.revision.id).toBe(revision.id);

    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: '{"kind":"resize","dimensions":{"widthMm":{"mode":"set","mm":900}}}' });
    const collision = await app.inject({ ...request, headers });
    expect(collision.statusCode).toBe(422);
    expect(collision.json().error).toMatch(/пересекаются/i);

    const connected = Promise.withResolvers<AbortSignal | undefined>();
    const disconnected = Promise.withResolvers<void>();
    const lateAnswer = Promise.withResolvers<Awaited<ReturnType<typeof callModel>>>();
    callPlannerModel.mockImplementationOnce(call => {
      connected.resolve(call.signal);
      call.signal?.addEventListener('abort', () => disconnected.resolve(), { once: true });
      return lateAnswer.promise;
    });
    const customer = new AbortController();
    const realHttp = fetch(httpOrigin + address, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: customer.signal,
    });
    const aborted = expect(realHttp).rejects.toMatchObject({ name: 'AbortError' });
    try {
      expect(await connected.promise).toBeDefined();
      customer.abort();
      await aborted;
      const observed = await Promise.race([disconnected.promise.then(() => true), pause(1_000, false, { ref: false })]);
      expect(observed).toBe(true);
      callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: '{"kind":"resize","dimensions":{"widthMm":{"mode":"set","mm":800}}}' });
      expect((await app.inject({ ...request, headers })).statusCode).toBe(200);
    } finally {
      customer.abort();
      await aborted;
      lateAnswer.resolve({ role: 'assistant', content: '{"kind":"resize","dimensions":{"widthMm":{"mode":"set","mm":800}}}' });
    }

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Awaited<ReturnType<typeof callModel>>>();
    callPlannerModel.mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });
    const pending = app.inject({ ...request, headers });
    try {
      await entered.promise;
      expect((await app.inject({ ...request, headers })).statusCode).toBe(429);
      const saved = await app.inject({
        method: 'POST', url: projectPath + '/revisions', headers: { ...headers, 'idempotency-key': 'planner-resize-apply' },
        payload: { baseRevisionId: revision.id, room, blocks: result.json().proposal.blocks },
      });
      expect(saved.statusCode, saved.body).toBe(201);
      const next = saved.json().project.revision;
      expect(next.snapshot).toMatchObject({ room, blocks: [wider, neighbor] });
      const shape: Scene = (await app.inject({ url: `${projectPath}/revisions/${next.id}/scene`, headers })).json();
      const side = shape.panels.find(part => part.id === block.id + '/side-l')!;
      expect(side.max[0] - side.min[0]).toBe(16);
    } finally {
      release.resolve({ role: 'assistant', content: '{"kind":"resize","dimensions":{"widthMm":{"mode":"set","mm":800}}}' });
    }
    expect((await pending).statusCode).toBe(409);
    expect((await app.inject({ ...request, headers })).statusCode).toBe(409);
    expect(callPlannerModel).toHaveBeenCalledTimes(5);
  });

  it('предлагает прямую и Г-образную кухни вместе с точными отступами и сохраняет их только при применении', async () => {
    callPlannerModel.mockClear();
    const route = `${prefix}/planner/projects`;
    const headers = { cookie: alice };
    const room = {
      widthMm: 3900, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100,
      openings: [{ id: 'existing-door', wall: 'back', kind: 'door', offsetMm: 0, widthMm: 800, bottomMm: 0, heightMm: 2100 }],
    };
    const existing = { id: 'existing-cabinet', templateId: 'base-door', templateVersion: 1,
      dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 }, wall: 'front', offsetMm: 300, elevationMm: 0 };
    const created = await app.inject({
      method: 'POST', url: route, headers: { ...headers, 'idempotency-key': 'planner-kitchen-project' },
      payload: { name: 'Проверка двух кухонь', room, blocks: [existing] },
    });
    expect(created.statusCode).toBe(201);
    const { project: { id, revision } } = created.json();
    const address = `${route}/${id}`;
    const propose = (baseRevisionId: string, instruction: string, cookie = alice) => app.inject({
      method: 'POST', url: address + '/kitchen-proposal', headers: { cookie },
      payload: { baseRevisionId, instruction },
    });
    const make = async (baseRevisionId: string, blocks: unknown[], key: string) => {
      const saved = await app.inject({
        method: 'POST', url: address + '/revisions', headers: { ...headers, 'idempotency-key': key },
        payload: { baseRevisionId, room, blocks },
      });
      expect(saved.statusCode, saved.body).toBe(201);
      return saved.json().project.revision;
    };
    const answer = (layout: object) => callPlannerModel.mockResolvedValueOnce({
      role: 'assistant', content: JSON.stringify({ kind: 'kitchen', layout }),
    });

    expect((await propose(revision.id, 'Прямая кухня 2400 мм', bob)).statusCode).toBe(404);
    expect((await propose(randomUUID(), 'Прямая кухня 2400 мм')).statusCode).toBe(409);
    expect(callPlannerModel).not.toHaveBeenCalled();

    const roles = [
      { templateId: 'sink-base', widthMm: 800 }, { templateId: 'base-drawers', widthMm: 600 },
      { templateId: 'appliance-base', widthMm: 600 }, { templateId: 'base-door' },
    ];
    const wall = { wall: 'back', lengthMm: 2400, roles };
    answer({ shape: 'straight', legs: [{ ...wall, offsetMm: 0 }] });
    const blocked = await propose(revision.id, 'Прямая от левого угла задней стены на 2400 мм');
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json().error).toMatch(/про[её]м/i);

    answer({ shape: 'straight', legs: [wall] });
    const proposed = await propose(revision.id, 'Прямая вдоль задней стены на 2400 мм, мойка шириной 800 мм');
    expect(proposed.statusCode, proposed.body).toBe(200);
    const straight = proposed.json().proposal;
    expect(straight).toMatchObject({ kind: 'kitchen', shape: 'straight', baseRevisionId: revision.id,
      legs: [{ wall: 'back', lengthMm: 2400, offsetMm: 800, reservedMm: 0 }] });
    expect(straight.blocks.map((block: typeof existing) => block.dimensions.widthMm)).toEqual([800, 600, 600, 400]);
    expect((await app.inject({ url: address, headers })).json().project.revision).toEqual(revision);
    const applied = await make(revision.id, straight.blocks, 'planner-straight-apply');
    expect(applied.snapshot).toMatchObject({ room, blocks: straight.blocks });

    answer({ shape: 'corner', legs: [{ ...wall, lengthMm: 3000 },
      { wall: 'right', lengthMm: 1800, roles: [{ templateId: 'base-door' }, { templateId: 'base-drawers' }] }] });
    const cornerResponse = await propose(applied.id, 'Г-образная кухня 3000 мм по задней и 1800 мм по правой стене');
    expect(cornerResponse.statusCode, cornerResponse.body).toBe(200);
    const corner = cornerResponse.json().proposal;
    expect(corner).toMatchObject({ kind: 'kitchen', shape: 'corner', baseRevisionId: applied.id, legs: [
      { wall: 'back', lengthMm: 3000, offsetMm: 900, reservedMm: 0 },
      { wall: 'right', lengthMm: 1800, offsetMm: 620, reservedMm: 620 },
    ] });
    expect((await app.inject({ url: address, headers })).json().project.revision.id).toBe(applied.id);
    const newRevision = await make(applied.id, corner.blocks, 'planner-corner-apply');
    const scene: Scene = (await app.inject({ url: `${address}/revisions/${newRevision.id}/scene`, headers })).json();
    expect(scene.panels.filter(part => part.role === 'countertop')).toHaveLength(2);
    expect((await propose(applied.id, 'Г-образная кухня')).statusCode).toBe(409);
    expect(callPlannerModel).toHaveBeenCalledTimes(3);
  });
});
