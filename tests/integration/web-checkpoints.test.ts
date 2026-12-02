import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { compileWebModel, webSpecSchema } from '@bazis/web-model';
import { digest, WebStore } from '../../apps/api/src/web/storage.js';
import { LEGACY_GLM_MODEL, type Job, type ReviewAttachment, type Upload, type WebModelChoice } from '../../apps/api/src/web/types.js';
import { furnitureTool } from '../../packages/web-model/src/model-steps.js';
import { observationCheckpoint } from '../../packages/web-model/src/observation-checkpoint.js';
import { withTurnCheckpoints } from '../../packages/web-model/src/validated-step-cache.js';

const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const owner = 'employee:checkpoint-qa';
const selectedModel: WebModelChoice = {...LEGACY_GLM_MODEL,provider:'opencode-go',vision:true,available:true,free:false};
const otherModel: WebModelChoice = {id:'opencode/checkpoint-fixture-vision',name:'Изолированный каталог',
  provider:'opencode',vision:true,available:true,free:true};
const approval = 'Оцени размеры по фото.';
const initial = 'Сделай кухню. Изображение №2 — целевой вид.';
const observation = {lines:['Столешница из кварцевого агломерата.','Ширина по обмеру не известна.']};
const operation = 'furniture_transcribe_card';
const tool = furnitureTool(operation,'Буквальные сведения',z.object({lines:z.array(z.string()).nonempty()}).strict());

function checkpoint(job:Job,images:ReviewAttachment[]) {
  if(job.request.kind!=='chat')throw Error('Expected the actual model selected for a chat turn.');
  return observationCheckpoint({session:job.project_id,deadline:Infinity,forceTool:operation,tools:[tool],messages:[
    {role:'system',content:'Считай только техническую карточку.'},
    {role:'user',content:images.map(image=>({type:'image_url',image_url:{url:`data:${image.mimeType};base64,${image.data}`}}))},
  ]},'reference',job.request.modelId);
}

describe.skipIf(!connectionString)('PostgreSQL: повторное чтение проверенных наблюдений для уточнения',()=>{
  const schema='web_checkpoints_test_'+randomUUID().replaceAll('-','');
  let admin:pg.Pool;
  let pool:pg.Pool;
  let store:WebStore;
  let sourcePictures:Upload[];
  let changedPicture:Upload;
  let folder:string|undefined;
  const imagesOnDisk:string[]=[];

  beforeAll(async()=>{
    admin=new pg.Pool({connectionString});
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool=new pg.Pool({connectionString,options:`-c search_path=${schema},pg_catalog`});
    for(const file of ['004_web_projects.sql','005_shared_web_demo.sql','006_web_viewer_cache.sql','007_web_model_receipts.sql',
      '008_web_release_gate.sql','009_web_receipt_telemetry.sql','010_web_dimension_reviews.sql','011_web_turn_checkpoints.sql','012_web_receipt_diagnostics.sql', '025_web_organizations.sql', '026_web_assemblers.sql'])
      await pool.query(await readFile(new URL(`../../packages/storage/migrations/${file}`,import.meta.url),'utf8'));
    store=new WebStore(pool);
    folder=await mkdtemp(join(tmpdir(),'pero-checkpoint-fixtures-'));
    const picture=async (name:string,background:string):Promise<Upload>=>{
      const bytes=await sharp({create:{width:84,height:100,channels:3,background}}).png().toBuffer();
      const path=join(folder!,randomUUID()+'.png');
      await writeFile(path,bytes,{flag:'wx'});
      imagesOnDisk.push(path);
      return {name,mimeType:'image/png',path,hash:digest(bytes)};
    };
    sourcePictures=await Promise.all([picture('чертёж.png','#64a180'),picture('техкарта.png','#fdfbf4')]);
    changedPicture=await picture('техкарта.png','#a44036');
  });

  afterAll(async()=>{
    if(folder){
      await Promise.all(imagesOnDisk.map(path=>unlink(path)));
      await rmdir(folder);
    }
    await pool?.end();
    if(admin){
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  async function turn(projectId:string,text:string,uploads:Upload[]=[],model=selectedModel,ownerKey=owner) {
    const emitted=await store.enqueue(ownerKey,projectId,randomUUID(),{kind:'chat',text,referenceMode:'with-references'},
      uploads,async()=>({id:model.id,model}));
    const active=await store.claim();
    expect(active?.id).toBe(emitted.id);
    return active!;
  }

  it('разделяет очереди и восстанавливает тот же локальный ход с сохранённым этапом после истечения аренды',async()=>{
    const edited=await store.createProject(owner,'Локальная редакция');
    const remote=await store.createProject(owner,'Планировщик');
    const start=await turn(edited,'Построй корпус');
    const spec=webSpecSchema.parse({version:1,name:'Контрольный корпус',modules:[{id:'cabinet',name:'Шкаф',width:600,height:720,depth:400,doors:2}]});
    await store.finish(start,{status:'ready',text:'Собрано.',artifact:{spec,...compileWebModel(spec),b3d:Buffer.from('BZ85-fixture')}});
    const select=async()=>({id:selectedModel.id,model:selectedModel});
    const model=await store.enqueue(owner,remote,randomUUID(),{kind:'chat',text:'Сделай крышку по описанию'},[],select);
    const exact=await store.enqueue(owner,edited,randomUUID(),{kind:'chat',text:'Сделай ширину 700 мм'},[],select);
    const [localJob,modelJob]=await Promise.all([store.claim('local'),store.claim('model')]);
    expect(localJob).toMatchObject({id:exact.id,attempts:1,request:{localEdit:'candidate'}});
    expect(modelJob?.id).toBe(model.id);
    await (await store.checkpoints(localJob!)).save('accepted-local-plan',{width:700});
    await pool.query("UPDATE web_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[exact.id]);
    expect(await store.claim('model')).toBeNull();
    expect(await store.deferLocalEdit(localJob!)).toBe(false);
    const restored=await store.claim('local');
    expect(restored).toMatchObject({id:exact.id,attempts:2});
    expect(restored!.lease_token).not.toBe(localJob!.lease_token);
    expect((await store.checkpoints(restored!)).values.get('accepted-local-plan')).toEqual({width:700});
    expect(await store.finish(localJob!,{status:'ready',text:'Старая попытка.'})).toBe(false);
    expect(await store.deferLocalEdit(restored!)).toBe(true);
    expect(await store.claim('local')).toBeNull();
    const redirected=await store.claim('model');
    expect(redirected).toMatchObject({id:exact.id,attempts:2});
    expect(redirected!.request).not.toHaveProperty('localEdit');
    expect(await store.finish(redirected!,{status:'ready',text:'Завершено.'})).toBe(true);
    expect(await store.finish(modelJob!,{status:'ready',text:'Завершено.'})).toBe(true);
  });

  it('во время выпуска разрешает владельцу один согласованный повтор исходного сообщения',async()=>{
    const project=await store.createProject(owner,'Проверка исходного сообщения');
    const failed=await turn(project,initial,sourcePictures);
    await store.finish(failed,{status:'failed',error:'Первоначальная попытка прервалась.'});
    const file=join(folder!,randomUUID()+'.json'), image='ghcr.io/example/web@sha256:'+digest('tested image');
    const {rows:[stored]}=await pool.query('SELECT request_hash FROM web_turns WHERE id=$1',[failed.id]);
    const permit={version:1,image,projectId:project,turnId:failed.id,generation:0,ownerSha256:digest(owner),
      requestHash:stored.request_hash,sourceHashes:sourcePictures.map(p=>p.hash),expected:{rules:[{label:'Физическая панель'}]},
      expiresAt:new Date(Date.now()+15*60_000).toISOString()};
    vi.stubEnv('PERO_CAD_RELEASE_RETRY_FILE',file);
    vi.stubEnv('PERO_CAD_RELEASE_IMAGE',image);
    await pool.query('UPDATE web_release_gate SET paused=true');
    const denied={statusCode:503};
    try{
      await expect(store.retry(owner,project,failed.id,0)).rejects.toMatchObject(denied);
      for(const other of [{...permit,expiresAt:new Date(0).toISOString()},{...permit,image:image+'x'},
          {...permit,sourceHashes:[...permit.sourceHashes].reverse()},{...permit,requestHash:digest('other content')}]){
        await writeFile(file,JSON.stringify(other));
        await expect(store.retry(owner,project,failed.id,0)).rejects.toMatchObject(denied);
      }
      await writeFile(file,JSON.stringify(permit));
      await expect(store.retry('employee:other',project,failed.id,0)).rejects.toMatchObject(denied);
      await expect(store.retry(owner,project,randomUUID(),0)).rejects.toMatchObject(denied);
      await expect(store.enqueue(owner,project,randomUUID(),{kind:'chat',text:'Ещё один запрос'},[])).rejects.toMatchObject(denied);
      const attempts=await Promise.all([store.retry(owner,project,failed.id,0),store.retry(owner,project,failed.id,0)]);
      expect(attempts.map(item=>item.id)).toEqual([failed.id,failed.id]);
      const work=await store.claim();
      expect(work?.id).toBe(failed.id);
      await store.finish(work!,{status:'failed',error:'Новая попытка завершилась.'});
      await expect(store.retry(owner,project,failed.id,1)).rejects.toMatchObject(denied);
      const {rows:[result]}=await pool.query('SELECT request_hash,request FROM web_turns WHERE id=$1',[failed.id]);
      expect(result.request_hash).toBe(permit.requestHash);
      expect(result.request.retryGeneration).toBe(1);
      expect(result.request.text).toBe(initial);
      expect(result.request.releaseVerification).toBe(digest(JSON.stringify(permit)));
    }finally{
      await pool.query('UPDATE web_release_gate SET paused=false');
      await unlink(file).catch(()=>{});
      vi.unstubAllEnvs();
    }
  });

  async function seed(projectId:string) {
    const active=await turn(projectId,initial,sourcePictures);
    const images=await store.images(active,tmpdir());
    expect(images.map(image=>image.name)).toEqual(sourcePictures.map(picture=>picture.name));
    await withTurnCheckpoints(await store.checkpoints(active),async()=>{
      const step=checkpoint(active,images);
      expect(step?.restore()).toBeUndefined();
      await step?.save({role:'assistant',tool_calls:[{id:'validated-fixture',type:'function',
        function:{name:operation,arguments:JSON.stringify(observation)}}]});
    });
    expect((await store.checkpoints(active)).values.size).toBe(1);
    expect(await store.finish(active,{status:'clarify',text:'Согласуйте эскизные размеры.'})).toBe(true);
    return active;
  }

  it('возвращает исходный подтверждённый расчёт после нескольких разрешений оценить размеры без новых фото',async()=>{
    const project=await store.createProject(owner,'Один комплект исходников');
    const original=await seed(project);
    const clarification=await turn(project,approval);
    const attachments=await store.images(clarification,tmpdir());
    expect(attachments.every(image=>image.source==='project'&&image.sourceTurnId===original.id)).toBe(true);
    const saved=await store.checkpoints(clarification);
    expect(saved.values.size).toBe(1);
    await withTurnCheckpoints(saved,async()=>{
      const response=checkpoint(clarification,attachments)?.restore();
      expect(JSON.parse(response!.tool_calls![0].function.arguments)).toEqual(observation);
    });
    expect(await store.finish(clarification,{status:'clarify',text:'Уточните ещё один параметр.'})).toBe(true);
    const repeated=await turn(project,approval);
    expect((await store.checkpoints(repeated)).values.size).toBe(1);
    expect(await store.finish(repeated,{status:'ready',text:'Разбор готов.'})).toBe(true);
  });

  it('не переносит сведения в соседний проект даже с теми же файлами и той же выбранной моделью',async()=>{
    const project=await store.createProject(owner,'Старый комплект');
    await seed(project);
    const neighbor=await store.createProject(owner,'Новый проект того же сотрудника');
    const base=await turn(neighbor,initial,sourcePictures);
    expect(await store.finish(base,{status:'clarify',text:'Разрешите оценку.'})).toBe(true);
    const active=await turn(neighbor,approval);
    const saved=await store.checkpoints(active);
    expect(saved.values.size).toBe(0);
    const files=await store.images(active,tmpdir());
    await withTurnCheckpoints(saved,async()=>expect(checkpoint(active,files)?.restore()).toBeUndefined());
    expect(await store.finish(active,{status:'ready',text:'Разбор готов.'})).toBe(true);
  });

  it('начинает чтение заново при загрузке нового фото под прежним именем',async()=>{
    const project=await store.createProject(owner,'Замена исходного кадра');
    await seed(project);
    const active=await turn(project,approval,[changedPicture]);
    const current=(await store.images(active,tmpdir())).find(image=>image.source==='current')!;
    expect(current.name).toBe(sourcePictures[1].name);
    expect(current.contentHash).not.toBe(sourcePictures[1].hash);
    expect(Buffer.from(current.data,'base64')).toEqual(await readFile(changedPicture.path));
    expect((await store.checkpoints(active)).values.size).toBe(0);
    expect(await store.finish(active,{status:'ready',text:'Новый разбор готов.'})).toBe(true);
  });

  it('учитывает фактически записанную модель, даже когда PostgreSQL возвращает наблюдения по тем же файлам',async()=>{
    const project=await store.createProject(owner,'Изменение выбранной модели');
    const previous=await seed(project);
    const active=await turn(project,approval,[],otherModel);
    expect(active.request.kind==='chat'&&active.request.modelId).toBe(otherModel.id);
    const saved=await store.checkpoints(active);
    expect(saved.values.size).toBe(1);
    const files=await store.images(active,tmpdir());
    await withTurnCheckpoints(saved,async()=>{
      // Only the original model fingerprint matches this physically stored record.
      expect(checkpoint(previous,files)?.restore()).toBeDefined();
      expect(checkpoint(active,files)?.restore()).toBeUndefined();
    });
    expect(await store.finish(active,{status:'ready',text:'Разбор новой моделью готов.'})).toBe(true);
  });
});
