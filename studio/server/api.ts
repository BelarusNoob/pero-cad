import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { Thumbnails } from './thumbnails.js';
import { StudioAccess, teamMayRun, type Access, type Actor, type TeamRoster } from './access.js';
import { registerExpenses } from './expenses.js';
import { isSiteWorkspace } from './site.js';
import sharp from 'sharp';
import { z } from 'zod';
import { userMessage } from '../agent/dialog.js';
import { compare } from '../agent/compare.js';
import { GeometryQueue, BoringQueue, MotionQueue } from './geometry-queue.js';
import {boringReport} from './boring-report.js';
import {connectionReport} from '../kernel/connection-report.js';
import {panelBounds} from '../kernel/dimensions.js';
import {linkSheet} from '../kernel/panel-identity.js';
import {explainAccess} from '../kernel/access-details.js';
import { sourceMotionIds } from '../kernel/motion-review.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { registerViewer } from './viewer.js';
import {convertFile} from './convert.js';
import { PauseConflict, ScreenConflict } from '../agent/session.js';
import {providerIssue,readProviderIssue} from '../provider/issue.js';
import type { ScreenContext } from '../agent/screen-types.js';
import { SessionArchive, type TrialFile } from '../agent/archive.js';
import { runnerReceipts, visibleTrial, visibleJoints, visibleHardware, inheritCalls } from './runner-receipts.js';
import {bearingReceipt} from './bearing-receipts.js';
import {mountHistory} from '../agent/finish-history.js';
import {laterRunnerInspection} from './runner-inspections.js';
import {assemblySource,providerPause} from './recovery.js';
import { SessionJournal, type Entry, type SessionKey } from '../agent/journal.js';
import { openItem, openStoredItem, type StudioBackend, type StudioStorage } from '../agent/service.js';
import type { Snapshot } from '../agent/workspace.js';

export type TeamIdentity=TeamRoster & {
  currentSession:(request:FastifyRequest)=>Promise<{kind:string;owner_key:string;invite_hash?:string|null}|null>;
};
type Execution =
  | {execution:'external';backend:StudioStorage;onReport?:never}
  | {execution?:'embedded';backend:StudioBackend;onReport?:()=>Promise<void>};
type Service = Execution & ({team:TeamIdentity;userId?:never;admin?:never}|{team?:never;userId:string;admin?:boolean}) & {
  workspaceId: string;
  origin?:string;
  profiles: { id: string; title: string; reasoning?: string }[];
  skpConverter?:string;
};

const uuid = z.string().uuid();
const messageId = z.string().min(1).max(200).regex(/^[^\p{C}\p{Zl}\p{Zp}/\\]+$/u);
const index = z.string().regex(/^(0|[1-9]\d*)$/).transform(Number).pipe(z.number().int().safe());
const formats = new Map([
  ['image/png','png'], ['image/jpeg','jpeg'], ['image/webp','webp'], ['image/gif','gif'],
]);
const note = z.object({ revisionId: uuid, partId: z.string(), text: z.string() }).strict();
const answer = z.object({ question: z.string(), answer: z.string() }).strict();
// Сохраняем ID программы как есть, включая пробелы, кириллицу и пути импортёра.
const screenId=z.string().regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u).refine(value=>value.trim()!=='');
const frame=z.object({
  jpeg:z.string().min(1).max(1_400_000).optional(),
  xray:z.boolean(),grid:z.boolean(),dimensions:z.boolean(),
  selected:z.object({
    id:screenId,sourceId:screenId.optional(),name:z.string().regex(/\S/u),
  }).strict().optional(),
  inspectionPair:z.tuple([screenId,screenId]).optional(),
  hidden:z.array(screenId).optional(),transparent:z.array(screenId).optional(),
  motions:z.array(z.object({id:screenId,open:z.number().min(0).max(1)}).strict()).optional(),
}).strict();
const screen:z.ZodType<ScreenContext>=z.object({
  revisionId:uuid,source:z.enum(['assembly','sketch','working']),sha256:z.string().regex(/^[0-9a-f]{64}$/u),
  jobId:uuid.optional(),targetJobId:uuid.optional(),turnSeq:z.number().int().safe().nonnegative(),
  checkpointSeq:z.number().int().safe().positive().optional(),
  frame:frame.optional(),
}).strict().refine(value=>{
  const pair=value.frame?.inspectionPair;
  if(pair&&(value.source!=='assembly'||pair[0]===pair[1]||value.frame?.selected?.id!==pair[0]))return false;
  if(value.source==='working')
    return value.checkpointSeq!==undefined && value.jobId!==undefined && value.targetJobId===undefined;
  return value.checkpointSeq===undefined && (value.source==='assembly'
    ? value.jobId!==undefined && value.jobId===value.targetJobId
    : value.jobId===undefined);
});
const message = z.object({
  id: messageId,
  profile: z.string(),
  mode: z.enum(['now','queue']),
  baseRevisionId: uuid.optional(),
  baseJobId: uuid.optional(),
  resumeJobId:uuid.optional(),
  screen:screen.optional(),
  input: z.object({
    text: z.string().optional(),
    images: z.array(z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() }).strict()).optional(),
    notes: z.array(note).optional(), answers: z.array(answer).optional(),
  }).strict(),
}).strict();

// В журнале хранятся и служебные поля. На клиент передаём только разрешённую часть событий.
const eventRow = z.object({
  seq:z.number(), at:z.string(), kind:z.enum(['input','start','stop','progress','checkpoint','end']),
  stage:z.enum(['shape','runners','joints','hardware']).optional(),
  id:z.string().optional(), jobId:z.string().optional(), profile:z.string().optional(),
  mode:z.enum(['now','queue']).optional(), status:z.string().optional(), answer:z.string().optional(),
  revisionId:z.string().optional(), parentId:z.string().nullable().optional(), baseRevisionId:z.string().optional(),
  discardPending:z.boolean().optional(),
  issue:providerIssue.optional(),
  providerPaused:z.literal(true).optional(),recoveryBlocked:z.literal(true).optional(),recoverySeq:z.number().int().safe().positive().optional(),
  resumeJobId:uuid.optional(),
  baseJobId:uuid.optional(),hasAssembly:z.boolean().optional(),mountPending:z.boolean().optional(),
  assemblyJobId:uuid.optional(),assemblyCleared:z.boolean().optional(),
  join:z.string().nullable().optional(),
  input:z.object({
    text:z.string().optional(),
    images:z.array(z.object({ index:z.number(), mimeType:z.string() })).optional(),
    notes:z.array(note).optional(), answers:z.array(answer).optional(),
  }).optional(),
  questions:z.array(z.object({
    question:z.string(), options:z.array(z.string()).optional(), imageIndex:z.number().optional(), view:z.string().optional(),
  })).optional(),
  activity:z.object({
    type:z.string(), id:z.string().optional(), tool:z.string().optional(), label:z.string().optional(),
    delta:z.string().optional(), ok:z.boolean().optional(), message:z.string().optional(), durationMs:z.number().optional(),
  }).optional(),
});

function missing(reply: FastifyReply) {
  return reply.code(404).send({ error: 'Данные изделия недоступны.' });
}
function invalid(reply: FastifyReply) {
  return reply.code(400).send({ error: 'Проверьте сообщение, вложения и выбранную редакцию.' });
}

// Зрителю доступны измерения сеток. Вспомогательные данные проверки остаются на сервере.
const measurement=z.object({
  coverage:z.enum(['checked','partial','unavailable']),
  examined:z.number().int().safe().nonnegative(),
  notes:z.array(z.string()),
});
const visibleContacts=measurement.extend({
  pairs:z.array(z.object({
    partIds:z.tuple([z.string(),z.string()]),axis:z.enum(['x','y','z']),
    areaMm2:z.number().finite().positive(),gapMm:z.number().finite(),
  })),
  unconnected:z.array(z.string()),
  islands:z.array(z.array(z.string()).min(2)).optional(),
});
const visibleMotion=measurement.extend({
  motions:z.array(z.object({id:z.string(),label:z.string(),kind:z.string(),tested:z.number().int().safe().nonnegative()})),
  findings:z.array(z.object({motionId:z.string(),partIds:z.tuple([z.string(),z.string()]),
    fraction:z.number().min(0).max(1),volumeMm3:z.number().finite().positive()})),
});
// Сотруднику передаём только результаты замера и ссылки на видимые части этой сборки.
const visibleMountedMotion=measurement.extend({
  tested:measurement.shape.examined,unverified:measurement.shape.examined,
  parts:z.array(z.object({
    id:z.string(),name:z.string(),sourceId:z.string().optional(),kind:z.enum(['panel','solid','hardware']),
  })),
  motions:z.array(visibleMotion.shape.motions.element.extend({requiresOpen:z.array(z.string())})),
  findings:z.array(z.object({
    kind:z.enum(['travel','closed','seat','mechanism']),motionId:z.string().optional(),
    partIds:z.tuple([z.string(),z.string()]),fraction:z.number().min(0).max(1),
    intersection:z.enum(['volume','crossing']),volumeMm3:z.number().finite().positive().optional(),
    beforeDrilling:z.literal(true).optional(),
  })),
});
const visibleReview=measurement.extend({
  findings:z.array(z.object({
    kind:z.enum(['overlap','duplicate']),partIds:z.tuple([z.string(),z.string()]),
    volumeMm3:z.number().finite().positive(),
  })),
});

// Уже проверенная геометрия без повторного расчёта примыканий и присадки.
function shapePreview({artifact}:Snapshot) {
  const {scene,glb,hashes}=artifact;
  const materials = new Map(scene.materials.map(m=>[m.id,m]));
  const parts = [...scene.panels,...scene.solids??[]].map(p=>{
    const finish = materials.get(p.materialId);
    if (!finish || !p.sourcePartId) throw new Error('Нарушена связь детали с моделью.');
    return { id:p.id, sourceId:p.sourcePartId, name:p.name, material:finish.name,
      ...(finish.appearanceEstimate&&{appearanceEstimate:true as const}),
      materialId:p.materialId, color:finish.color, min:p.min, max:p.max };
  });
  const motions = (scene.motions??[]).map(({id,label,kind,base,tracks})=>({
    id,label,kind,base:base??0,
    tracks:tracks.map(t=>t.type==='slide'
      ? {type:t.type,partIds:t.partIds,offset:t.offset}
      : {type:t.type,partIds:t.partIds,pivot:t.pivot,axis:t.axis,angleDegrees:t.angleDegrees}),
  }));
  return {title:scene.name,bounds:scene.bounds,panelBounds:panelBounds(scene),parts,motions,issues:[],
    glb:glb.toString('base64'),b3d:'',sha256:hashes.b3d};
}

async function displayModel(snapshot:Snapshot,file:TrialFile|undefined,signal:AbortSignal) {
  if(!file)return shapePreview(snapshot);
  const view=await convertFile(file.b3d,'b3d','assembly.b3d',undefined,signal);
  if(view.sha256!==file.sha256)throw Error('Не удалось подтвердить файл сборки.');
  const {sourceFormat,referenceView,bounds,parts,motions,glb,sha256}=view;
  return {title:snapshot.result.scene.name,sourceFormat,referenceView,bounds,panelBounds:view.panelBounds,
    parts,motions,glb,sha256,b3d:'',issues:[]};
}

async function preview(snapshot:Snapshot,queue:GeometryQueue,signal:AbortSignal) {
  const {artifact}=snapshot;
  const {scene,issues}=artifact;
  const report=await queue.get(artifact,signal);
  const reviewed=visibleReview.safeParse(report);
  const contacts=visibleContacts.safeParse(report.contacts);
  const view=shapePreview(snapshot);
  const {parts}=view;
  const ids=new Set(parts.map(p=>p.sourceId));
  const hasParts=(keys:string[])=>keys.every(key=>ids.has(key)) && new Set(keys).size===keys.length;
  // Примыкания и пересечения проверяются отдельно. Ошибка чтения одного раздела не скрывает другой.
  const connectionReport=contacts.success && ids.size===parts.length &&
    contacts.data.pairs.every(p=>hasParts(p.partIds)) && hasParts(contacts.data.unconnected) &&
    (!contacts.data.islands || contacts.data.islands.every(hasParts))
    ? contacts.data : {
      coverage:'unavailable',examined:0,notes:['Не удалось подтвердить примыкания деталей.'],pairs:[],unconnected:[],
    };
  const volumes=reviewed.success && ids.size===parts.length && reviewed.data.findings.every(f=>hasParts(f.partIds))
    ? reviewed.data : {
      coverage:'unavailable',examined:0,notes:['Не удалось подтвердить результат проверки по геометрии сетки.'],findings:[],
    };
  // У нативного и экранного файлов разные ID групп. Связываем их через одну группу программы.
  const sourceIds=sourceMotionIds(scene);
  const bySource=new Map([...sourceIds].map(([web,key])=>[key,web]));
  const travel=visibleMotion.safeParse(report.motion);
  const motion=travel.success && sourceIds.size===bySource.size && ids.size===parts.length &&
    travel.data.motions.length===bySource.size && travel.data.motions.every(m=>bySource.has(m.id)) &&
    new Set(travel.data.motions.map(m=>m.id)).size===bySource.size &&
    travel.data.findings.every(f=>bySource.has(f.motionId)&&hasParts(f.partIds))
    ? {...travel.data,
      motions:travel.data.motions.map(m=>({...m,id:bySource.get(m.id)!})),
      findings:travel.data.findings.map(f=>({...f,motionId:bySource.get(f.motionId)!}))}
    : {coverage:'unavailable',examined:0,notes:['Не удалось подтвердить траектории этой редакции.'],motions:[],findings:[]};
  const geometryReview={...volumes,contacts:connectionReport,motion};
  return {...view,issues,geometryReview};
}

async function imageBytes(image: {mimeType:string;data:string},maxSide?:number) {
  const format=formats.get(image.mimeType);
  if(!format) return;
  const bytes=Buffer.from(image.data,'base64');
  if(bytes.toString('base64')!==image.data) return;
  const decoder=sharp(bytes);
  const meta=await decoder.metadata().catch(()=>undefined);
  if(meta?.format!==format || !meta.width || !meta.height)return;
  // Метаданные JPEG читаются даже при обрыве потока после заголовка.
  if(maxSide!==undefined && (Math.max(meta.width,meta.height)>maxSide ||
    !await decoder.raw().toBuffer().catch(()=>undefined)))return;
  return bytes;
}

type Row = {item_id:string;title:string|null;revision:string|null;updated:Date};
const listing = `
  WITH initial AS (
    SELECT DISTINCT ON (item_id) item_id, coalesce(event->'input'->>'text',event->>'text') AS title
    FROM studio_session_events WHERE workspace_id=$1 AND event->>'kind'='input'
      AND ($2::text[] IS NULL OR item_id=ANY($2))
    ORDER BY item_id,seq
  ), latest AS (
    SELECT DISTINCT ON (item_id) item_id, event->>'revisionId' AS revision
    FROM studio_session_events WHERE workspace_id=$1 AND event->>'kind'='end' AND event->>'status'='completed'
    ORDER BY item_id,seq DESC
  ), changed AS (
    SELECT item_id,max(recorded_at) AS updated FROM studio_session_events WHERE workspace_id=$1 GROUP BY item_id
  )
  SELECT initial.item_id,title,revision,updated FROM initial JOIN changed USING(item_id)
  LEFT JOIN latest USING(item_id) ORDER BY updated DESC,initial.item_id`;

// Обновление не может захватить шлюз между приёмом сообщения и появлением задания в очереди.
async function withReleaseGate(pool:Pool,save:(client:PoolClient)=>Promise<boolean>){
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const gate=await client.query('SELECT singleton FROM web_release_gate WHERE singleton AND NOT paused FOR SHARE SKIP LOCKED');
    const accepted=gate.rowCount?await save(client):null;
    await client.query('COMMIT');
    return accepted;
  }catch(error){
    await client.query('ROLLBACK');
    throw error;
  }finally{client.release();}
}

/** Идентификаторы пользователя и рабочей области задаёт авторизованный сервер, не тело запроса. */
export function registerApi(app:FastifyInstance, service:Service) {
  const {workspaceId,backend}=service;
  const security=new StudioAccess(backend.pool);
  const people=new WeakMap<FastifyRequest,Actor>();
  const roles=new WeakMap<FastifyRequest,Access>();
  const authorize=async(request:FastifyRequest):Promise<Actor|null>=>{
    if(!service.team)return {workspaceId,userId:service.userId,admin:!!service.admin};
    const identity=await service.team.currentSession(request);
    if(!identity || identity.kind!=='invite' || !identity.invite_hash ||
       service.team.invites.get(identity.owner_key)!==identity.invite_hash)return null;
    return {workspaceId,userId:identity.owner_key,admin:service.team.systemAdministratorOwners?.has(identity.owner_key)===true};
  };
  const forbidden=(reply:FastifyReply)=>reply.code(403).send({error:'Недостаточно прав на это действие.'});
  const thumbnails=new Thumbnails();
  const geometry=new GeometryQueue();
  const boringQueue=new BoringQueue();
  const motionQueue=new MotionQueue();
  const profiles=service.profiles.map(({id,title,reasoning})=>({id,title,reasoning}));
  const titles=new Map<string,string>();
  const archive=new SessionArchive(backend.privateArchive);
  const journal=new SessionJournal(backend.pool);
  const root='/studio-api/items';
  const directory=createHash('sha256').update(workspaceId).digest('hex');
  const {team}=service;
  const open=(itemId:string)=>openStoredItem({workspaceId,itemId},backend);
  const workers=new Set<Promise<void>>();
  const run=(itemId:string,work:StudioBackend)=>{
    const secured=team?{...work,mayRun:teamMayRun(work.pool,workspaceId,team,work.mayRun)}:work;
    const job=openItem({workspaceId,itemId},secured).work()
      .then(()=>service.onReport?.())
      .catch(()=>{app.log.error('Не удалось завершить задание студии или выгрузить расходы.');})
      .finally(()=>workers.delete(job));
    workers.add(job);
  };

  app.register(async routes=>{
    routes.addHook('onRequest',async(request,reply)=>{
      const actor=await authorize(request);
      if(!actor)return reply.code(401).send({error:'Войдите по действующему приглашению.'});
      people.set(request,actor);
      reply.header('Cache-Control','private, no-store');
    });
    routes.addHook('preHandler',async(request,reply)=>{
      const raw=(request.params as {id?:string}).id;
      if(raw===undefined)return;
      const id=uuid.parse(raw);
      const actor=people.get(request)!;
      const access=service.team?await security.permission(actor,id):'owner';
      const route=request.routeOptions.url??'';
      if(!access){
        // Первичная отправка создаёт изделие. Попытка присвоить существующий id блокируется при claim.
        if(route.endsWith('/:id/messages'))return;
        return missing(reply);
      }
      if(route.endsWith('/:id/access') && access!=='owner' && access!=='admin')return forbidden(reply);
      if(access==='viewer' && (request.method==='POST' || route.endsWith('/b3d') || route.includes('/checkpoints/') ||
        route.includes('/images/') || route.endsWith('/runners') || route.includes('/runners/')))return forbidden(reply);
      roles.set(request,access);
    });
    registerViewer(routes,{root:join(backend.privateArchive,'incoming',directory),skpConverter:service.skpConverter});
    if(service.origin)registerExpenses(routes,{authorize,pool:backend.pool,origin:service.origin});
    routes.addHook('preClose',async()=>{await Promise.all([geometry.close(),boringQueue.close(),motionQueue.close()]);});
    routes.addHook('onClose',async()=>{await Promise.allSettled([...workers]);});
    routes.setErrorHandler((error,_,reply)=>{
      if(error instanceof PauseConflict || error instanceof ScreenConflict)return reply.code(409).send({error:error.message});
      const code=error instanceof Error && 'statusCode' in error ? error.statusCode:undefined;
      if(code===403)return forbidden(reply);
      if(code===413)return reply.code(413).send({error:'Вложения слишком велики. Уменьшите изображения.'});
      if(code===400 || code===415 || error instanceof z.ZodError)return invalid(reply);
      return reply.code(500).send({error:'Не удалось обработать запрос студии.'});
    });

    const principal=({userId,admin}:Actor)=>({userId,admin});
    if(team)routes.get('/studio-api/session',async req=>principal(people.get(req)!));

    routes.get(root,async request=>{
      const actor=people.get(request)!;
      const allowed=service.team?await security.list(actor):null;
      const {rows}=await backend.pool.query<Row>(listing,[workspaceId,allowed?[...allowed.keys()]:null]);
      const items=rows.filter(row=>uuid.safeParse(row.item_id).success).map(row=>{
        const access=allowed?.get(row.item_id)??'owner';
        const cached=titles.get(row.item_id+'/'+row.revision);
        const caption=cached ?? (access==='viewer'?'Общее изделие':row.title?.trim().replace(/\s+/gu,' ').slice(0,100));
        return {id:row.item_id,title:caption||'Изделие по фото',updatedAt:row.updated.toISOString(),access,
          revisionId:row.revision??undefined};
      });
      return {items,profiles,admin:actor.admin && !!service.origin,team:!!team,principal:team?principal(actor):undefined};
    });

    async function directoryFor(actor:Actor,id:string){
      if(!service.team)return {members:[]};
      const current=new Map((await security.grants(actor,id)).map(g=>[g.userId,g.role]));
      const owner=await security.owner(actor,id);
      const members=[...service.team.invites.keys()]
        .filter(userId=>userId!==owner && !service.team?.systemAdministratorOwners?.has(userId))
        .map(userId=>({userId,name:userId.replace(/^employee:/,''),role:current.get(userId)??null}));
      return {members};
    }
    routes.get<{Params:{id:string}}>(root+'/:id/access',async req=>
      directoryFor(people.get(req)!,req.params.id));
    routes.post<{Params:{id:string}}>(root+'/:id/access',async(req,reply)=>{
      const actor=people.get(req)!;
      const {id}=req.params;
      const {userId,role}=z.object({userId:z.string().min(1),role:z.enum(['viewer','editor']).nullable()}).strict().parse(req.body);
      if(!service.team || !service.team.invites.has(userId) ||
        service.team.systemAdministratorOwners?.has(userId) || userId===await security.owner(actor,id))return invalid(reply);
      await security.grant(actor,id,userId,role);
      return directoryFor(actor,id);
    });
    routes.get<{Params:{id:string;rev:string}}>(root+'/:id/revisions/:rev/thumbnail',async(req,reply)=>{
      const {id,rev}=req.params;
      const key=id+'/'+uuid.parse(rev);
      const bytes=await thumbnails.get(key,async()=>{
        const source=await open(id).session.restore(rev).catch(()=>undefined);
        if(!source?.snapshot)return;
        titles.set(key,source.snapshot.artifact.scene.name);
        return source.snapshot.artifact.glb;
      });
      if(!bytes)return missing(reply);
      return reply.type('image/webp').send(bytes);
    });

    routes.get<{Params:{id:string};Querystring:{after?:string}}>(root+'/:id',async request=>{
      const itemId=uuid.parse(request.params.id);
      const scope={workspaceId,itemId};
      const session=open(itemId).session;
      const after=index.parse(request.query.after??'0');
      const access=roles.get(request);
      if(access==='viewer')return {events:[],active:false,revisions:await session.revisions(),access};
      const log=await journal.read(scope);
      // Список редакций и состояние задания относятся к тому же снимку журнала, что и сообщения.
      const {active,queued,paused,pausedJobId}=await session.dispatchState(log);
      const revisions=await session.revisions(log);
      const events=[];
      for(const {seq,at,event:row} of log){
        if(seq<=after)continue;
        if(row.kind==='input' && !row.input){
          // В ранних журналах метаданные вложений были только в отдельном сообщении архива.
          const saved=typeof row.ref==='string' ? await archive.load(scope,row.ref).catch(()=>undefined) : undefined;
          const original=saved?.history[0];
          const images=original?.role==='user' && Array.isArray(original.content)
            ? original.content.filter(p=>p.type==='image').map(({mimeType},index)=>({index,mimeType})) : undefined;
          row.input={text:row.text,images};
        }
        const assemblyJobId=row.kind==='end'&&(row.status==='questions'||row.status==='completed')&&!row.hasAssembly
          ?row.carriedJobId:undefined;
        const recoveryBlocked=row.kind==='end'&&row.status==='failed'&&row.providerPaused===true&&row.recoveryBlocked===true?true:undefined;
        const providerPaused=providerPause(row)||recoveryBlocked?true:undefined;
        const recoverySeq=providerPaused&&typeof row.recoverySeq==='number'&&Number.isSafeInteger(row.recoverySeq)&&
          row.recoverySeq>0&&row.recoverySeq<seq?row.recoverySeq:undefined;
        const resumeJobId=row.kind==='input'?uuid.safeParse(row.resumeJobId).data:undefined;
        const issue=row.kind==='end'&&(row.status==='failed'||row.status==='unknown')
          ?readProviderIssue(row.issue):undefined;
        // Не показываем содержимое ошибки и неподтверждённый ответ
        // даже при чтении ранних форматов журнала.
        const failed=row.kind==='end'&&['failed','unknown','cancelled'].includes(String(row.status));
        const error=row.kind==='progress'&&row.activity!==null&&typeof row.activity==='object'&&
          'type'in row.activity&&row.activity.type==='error';
        events.push(eventRow.parse({...row,seq,at,assemblyJobId,issue,providerPaused,recoveryBlocked,recoverySeq,resumeJobId,
          stage:row.kind==='checkpoint'?row.stage:undefined,
          ...(failed&&{answer:undefined,questions:undefined}),...(error&&{activity:{type:'error'}})}));
      }
      return {events,revisions,active:!!active||queued,pausedJobId,paused:paused||undefined,access:service.team?access:undefined};
    });

    routes.post<{Params:{id:string}}>(root+'/:id/messages',{bodyLimit:64*1024*1024},async(request,reply)=>{
      const itemId=uuid.parse(request.params.id);
      const item=open(itemId);
      const actor=people.get(request)!;
      const {userId}=actor;
      const data=message.parse(request.body);
      if(data.baseJobId!==undefined&&!data.baseRevisionId)return invalid(reply);
      if(!profiles.some(p=>p.id===data.profile))return invalid(reply);
      if(service.team && !roles.has(request) && (data.resumeJobId || data.baseRevisionId || data.screen || data.input.notes?.length))return missing(reply);
      try {userMessage(data.input,Date.now());} catch {return invalid(reply);}
      for(const image of data.input.images??[])if(!await imageBytes(image))return invalid(reply);
      const jpeg=data.screen?.frame?.jpeg;
      if(jpeg!==undefined && !await imageBytes({mimeType:'image/jpeg',data:jpeg},1280))return invalid(reply);
      for(const revision of new Set(data.input.notes?.map(n=>n.revisionId))){
        const previous=await item.session.restore(revision).catch(()=>undefined);
        if(!previous?.snapshot)return missing(reply);
        const {panels,solids}=previous.snapshot.result.scene;
        const ids=new Set([...panels,...solids??[]].map(p=>p.id));
        if(data.input.notes?.some(n=>n.revisionId===revision && !ids.has(n.partId)))return invalid(reply);
      }
      const save=async(client?:PoolClient)=>{
        const rights=client?new StudioAccess(client):security;
        if(service.team && !await rights.claim(actor,itemId))return false;
        const target=client?openStoredItem({workspaceId,itemId},backend,client):item;
        await target.session.send({...data,userId});
        return true;
      };
      try{
        const accepted=service.execution==='external' && isSiteWorkspace(workspaceId)
          ? await withReleaseGate(backend.pool,save):await save();
        if(accepted===null)return reply.code(503).send({error:'Сайт обновляется. Повторите запрос через минуту.'});
        if(!accepted)return missing(reply);
      }catch(error){
        if(error instanceof Error && error.message==='Номер сообщения уже использован для другого запроса.')
          return reply.code(409).send({error:'Сообщение с таким номером уже было отправлено.'});
        if(error instanceof Error && error.message==='В этом изделии нет такой завершённой редакции.')return missing(reply);
        throw error;
      }
      // Внешнего работника будит запись input в БД. HTTP вправе завершиться сразу после её фиксации.
      if(service.execution!=='external')run(itemId,service.backend);
      return reply.code(202).send({ok:true});
    });

    routes.post<{Params:{id:string}}>(root+'/:id/stop',async(request,reply)=>{
      const session=open(uuid.parse(request.params.id)).session;
      if(!(await session.events()).length)return missing(reply);
      const data=z.object({discardJobId:uuid}).strict().optional().parse(request.body);
      await session.stop(data?.discardJobId);
      return {ok:true};
    });

    // Сверка принадлежит конкретному ответу в чате. Даже неизменённая модель может
    // обсуждаться несколько раз, поэтому нельзя брать историю последней редакции.
    async function assemblyProof(scope:SessionKey,jobId:string,log:Entry[]){
      const events=log.filter(row=>row.event.jobId===jobId);
      const end=events.at(-1)?.event;
      if(events[0]?.event.kind!=='start'||end?.kind!=='end'||end.status!=='completed'||
        typeof end.ref!=='string'||!uuid.safeParse(end.revisionId).success)return;
      const data=await archive.load(scope,end.ref).catch(()=>undefined);
      if(!data?.snapshot||data.snapshot.id!==end.revisionId)return;
      // Вопрос и пауза сами по себе не дают прав на скачивание.
      let proof=events;
      if(typeof end.heldJobId==='string'){
        if(!data.trial)return;
        const source=await assemblySource(archive,scope,log,end.heldJobId,events[0],data.trial,'held');
        if(!source)return;
        proof=source.events;
      }
      const calls=new Set<string>(),jointCalls=new Set<string>(),mountCalls=new Set<string>();
      for(const {event} of proof){
        if(event.kind!=='progress')continue;
        const activity=eventRow.shape.activity.safeParse(event.activity).data;
        if(activity?.type==='tool_end' && activity.id && activity.tool==='assess_runner' && activity.ok)
          calls.add(activity.id);
        if(activity?.type==='tool_end' && activity.id && activity.tool==='join_panels' && activity.ok)
          jointCalls.add(activity.id);
        if(activity?.type==='tool_end' && activity.id && activity.tool==='mount_hardware' && activity.ok)
          mountCalls.add(activity.id);
      }
      if(!calls.size&&!jointCalls.size&&!mountCalls.size)return;
      const records=mountHistory(data.history);
      if(data.trial&&typeof end.carriedJobId==='string'){
        const prior=await assemblySource(archive,scope,log,end.carriedJobId,proof[0],data.trial,'carried');
        if(prior){
          const inherited=inheritCalls(records,data.trial,prior.trial,jointCalls,mountCalls);
          if(inherited.joint)jointCalls.add(inherited.joint);
          if(inherited.runner)calls.add(inherited.runner);
        }
      }
      const receipts=runnerReceipts(records,calls,data.snapshot);
      const file=data.trial;
      const trial=file&&!('hardware' in file)&&!('joints' in file)?visibleTrial(records,calls,data.snapshot,file,receipts):undefined;
      const bearing=file&&'hardware'in file?bearingReceipt(records,proof,data.snapshot,file):undefined;
      const hardware=file&&'hardware'in file?
        visibleHardware(records,calls,jointCalls,mountCalls,data.snapshot,file,receipts,bearing?.report):undefined;
      const joints=file&&'joints' in file?visibleJoints(records,calls,jointCalls,data.snapshot,file,receipts):undefined;
      const base=file&&'hardware'in file?file.basis:file;
      const runner=base&&'joints'in base?base.runner:base;
      const expected=trial||joints||hardware?(runner?.runnerAxes??0)+(base&&'joints'in base?base.joints.axes:0)+(hardware?.axes??0):undefined;
      // Только у сотрудника с доступом к данным подтверждённой выдачи.
      const installation=file&&expected!==undefined&&data.installation?.sha256===file.sha256
        ?data.installation:undefined;
      const contacts=hardware&&bearing?.complete?bearing.report.rows:undefined;
      const runnerSites=file&&expected!==undefined&&runner?data.runnerSites:undefined;
      return {snapshot:data.snapshot,file,expected,receipts,trial,joints,hardware,installation,contacts,runnerSites};
    }

    type RunnerRequest={Params:{id:string;job:string}};
    async function runners(request:FastifyRequest<RunnerRequest>,reply:FastifyReply,action:'detail'|'file'|'preview'|'motion'){
      const scope={workspaceId,itemId:uuid.parse(request.params.id)};
      const jobId=uuid.parse(request.params.job);
      const log=await journal.read(scope);
      const proof=await assemblyProof(scope,jobId,log);
      if(!proof)return missing(reply);
      const {snapshot,file,expected,receipts,trial,joints,hardware}=proof;
      const revisionId=snapshot.id;
      if(action==='preview'||action==='motion'){
        if(!file||expected===undefined)return missing(reply);
        if(reply.raw.destroyed)return;
        const stop=new AbortController();
        const abort=()=>stop.abort();
        reply.raw.once('close',abort);
        try{
          if(action==='motion'){
            const report=await motionQueue.get(file,stop.signal);
            if(stop.signal.aborted)return;
            return {sha256:file.sha256,revisionId,jobId,...visibleMountedMotion.parse(report)};
          }
          const [view,audit]=await Promise.all([
            convertFile(file.b3d,'b3d','assembly.b3d',undefined,stop.signal),
            boringQueue.get(file,stop.signal),
          ]);
          if(stop.signal.aborted)return;
          if(view.sha256!==file.sha256)throw Error();
          return {...view,title:snapshot.result.scene.name,revisionId,jobId,
            panelSheet:linkSheet(audit.panelSheet,snapshot.result.scene.panels,expected)};
        }catch{
          if(stop.signal.aborted)return;
          const error=action==='motion'?'Не удалось подтвердить результаты проверки открывания.'
            :'Не удалось проверить 3D сборки. Можно скачать файл из этого ответа.';
          return reply.code(422).send({error});
        }finally{reply.raw.off('close',abort);}
      }
      if(action==='detail'){
        const runnerSites=file&&expected!==undefined
          ?(await laterRunnerInspection(archive,scope,log,jobId,file))??proof.runnerSites:undefined;
        const result={revisionId,receipts,trial,joints,hardware,installation:proof.installation,runnerSites};
        if(expected===undefined||!file)return result;
        if(reply.raw.destroyed)return;
        const controller=new AbortController();
        const cancel=()=>controller.abort();
        reply.raw.once('close',cancel);
        try{
          const audit=await boringQueue.get(file,controller.signal);
          if(controller.signal.aborted)return;
            const findings=audit.access?explainAccess(audit.access,snapshot):undefined;
            const access={
              coverage:findings?.coverage??'unavailable',examined:findings?.examined??0,
              implicitRotation:audit.implicitRotation,
              issues:(findings?.issues??[]).map(h=>({
                ownerId:h.ownerId,panelId:h.panelId,panel:h.panel,matePanel:h.matePanel,
                kind:h.kind,obstacleId:h.obstacleId,obstaclePanel:h.obstaclePanel,
                distanceMm:h.distanceMm,overlapMm:h.overlapMm,cup:h.cup,
              })),
            };
          const connections={sha256:file.sha256,...connectionReport(audit,snapshot,expected,proof.contacts)};
          return {...result,access,connections,boring:boringReport(audit,expected,snapshot),
            panelSheet:linkSheet(audit.panelSheet,snapshot.result.scene.panels,expected)};
        }finally{reply.raw.off('close',cancel);}
      }
      if(expected===undefined||!file)return missing(reply);
      return reply.type('application/octet-stream').header('X-Content-Type-Options','nosniff')
        .header('Content-Disposition','attachment; filename="PERO-trial-'+revisionId+'.b3d"').send(file.b3d);
    }
    routes.get<RunnerRequest>(root+'/:id/jobs/:job/runners',(req,rep)=>runners(req,rep,'detail'));
    routes.get<RunnerRequest>(root+'/:id/jobs/:job/runners/b3d',(req,rep)=>runners(req,rep,'file'));
    routes.get<RunnerRequest>(root+'/:id/jobs/:job/runners/preview',(req,rep)=>runners(req,rep,'preview'));
    routes.get<RunnerRequest>(root+'/:id/jobs/:job/runners/motion',(req,rep)=>runners(req,rep,'motion'));

    type DisplaySource={snapshot:Snapshot;file?:TrialFile};
    const closedFor=(log:Entry[],revision:string)=>
      log.filter(({event:e})=>e.kind==='end'&&e.status==='completed'&&e.revisionId===revision).reverse();
    const assemblyDecision=({event:e}:Entry)=>e.hasAssembly===true||e.carriedJobId!==undefined||e.assemblyCleared===true;
    async function publishedView(scope:SessionKey,revision:string,log:Entry[]):Promise<DisplaySource|undefined>{
      const closed=closedFor(log,revision);
      if(!closed.length)return;
      const link=closed.find(assemblyDecision);
      if(link&&!link.event.assemblyCleared){
        const carried=link.event.hasAssembly!==true;
        const job=uuid.parse(carried?link.event.carriedJobId:link.event.jobId);
        const matches=closed.filter(({event:e})=>e.jobId===job);
        if(matches.length!==1||carried&&matches[0].seq>=link.seq||
          matches[0].event.assemblyCleared||matches[0].event.hasAssembly===false)throw Error();
        const proof=await assemblyProof(scope,job,log);
        // Если выдача заявлена, отсутствие её доказательств нельзя скрывать
        // показом иной версии изделия из той же редакции.
        if(!proof?.file||proof.expected===undefined||proof.snapshot.id!==revision)throw Error();
        return {snapshot:proof.snapshot,file:proof.file};
      }
      if(!link){
        // В ранних журналах не было флага выдачи. Один успешный замер ещё
        // не означает, что есть сборка. Проверяем файл и его историю вместе.
        const candidates=new Set(log.flatMap(({event:e})=>{
          if(e.kind!=='progress'||typeof e.jobId!=='string')return [];
          const activity=eventRow.shape.activity.safeParse(e.activity).data;
          return activity?.type==='tool_end'&&activity.ok&&
            ['assess_runner','join_panels','mount_hardware'].includes(activity.tool??'')?[e.jobId]:[];
        }));
        for(const {event:e} of closed){
          if(e.hasAssembly!==undefined||typeof e.jobId!=='string'||!candidates.has(e.jobId))continue;
          const proof=await assemblyProof(scope,e.jobId,log);
          if(proof?.file&&proof.expected!==undefined&&proof.snapshot.id===revision)
            return {snapshot:proof.snapshot,file:proof.file};
        }
      }
      const {snapshot}=await open(scope.itemId).session.restore(revision);
      if(snapshot)return {snapshot};
    }

    async function withPreview<T>(reply:FastifyReply,read:(signal:AbortSignal)=>Promise<T|undefined>){
      if(reply.raw.destroyed)return;
      const controller=new AbortController();
      const cancel=()=>controller.abort();
      reply.raw.once('close',cancel);
      try{
        const view=await read(controller.signal);
        if(!controller.signal.aborted)return view??missing(reply);
      }catch{
        if(!controller.signal.aborted)return reply.code(422).send({error:'Не удалось открыть выбранную модель изделия.'});
      }finally{reply.raw.off('close',cancel);}
    }

    routes.get<{Params:{id:string;rev:string}}>(root+'/:id/revisions/:rev/display',async(request,reply)=>{
      const scope={workspaceId,itemId:uuid.parse(request.params.id)};
      const revision=uuid.parse(request.params.rev);
      return withPreview(reply,async signal=>{
        const available=await publishedView(scope,revision,await journal.read(scope));
        if(available)return displayModel(available.snapshot,available.file,signal);
      });
    });

    routes.get<{Params:{id:string;job:string;seq:string}}>(root+'/:id/jobs/:job/checkpoints/:seq',async(request,reply)=>{
      const scope={workspaceId,itemId:uuid.parse(request.params.id)};
      const jobId=uuid.parse(request.params.job),checkpointSeq=index.parse(request.params.seq);
      return withPreview(reply,async signal=>{
        const point=await open(scope.itemId).session.working(jobId,checkpointSeq);
        if(!point)return;
        const {snapshot,trial,stage}=point;
        const view=await displayModel(snapshot,trial,signal);
        // Конвертация может закончиться после закрытия хода или появления
        // следующего состояния. Повторно читаем только хвост журнала.
        const changes=await journal.read(scope,checkpointSeq);
        if(changes.some(({event:e})=>e.kind==='start'||e.kind==='stop'||e.kind==='end'||e.kind==='checkpoint')){
          const latest=await open(scope.itemId).session.working(jobId,checkpointSeq);
          if(!latest||latest.stage!==point.stage||latest.snapshot.id!==snapshot.id||
            (latest.trial?.sha256??latest.snapshot.artifact.hashes.b3d)!==view.sha256)return;
        }
        return {...view,jobId,revisionId:snapshot.id,checkpointSeq,stage};
      });
    });

    routes.get<{Params:{id:string;message:string;index:string}}>(root+'/:id/images/:message/:index',async(request,reply)=>{
      const session=open(uuid.parse(request.params.id)).session;
      const id=messageId.parse(request.params.message);
      const n=index.parse(request.params.index);
      const image=await session.image(id,n).catch(()=>undefined);
      const bytes=image && await imageBytes(image);
      if(!image||!bytes)return missing(reply);
      return reply.header('X-Content-Type-Options','nosniff').type(image.mimeType).send(bytes);
    });

    routes.get<{Params:{id:string;rev:string}}>(root+'/:id/revisions/:rev',async(request,reply)=>{
      const id=uuid.parse(request.params.id), revision=uuid.parse(request.params.rev);
      const data=await open(id).session.restore(revision).catch(()=>undefined);
      if(!data?.snapshot)return missing(reply);
      if(reply.raw.destroyed)return;
      const controller=new AbortController();
      const cancel=()=>controller.abort();
      reply.raw.once('close',cancel);
      try{
        const {artifact}=data.snapshot;
        // Архив до введения нативной ориентации требует перевыпуска при
        // скачивании. Не показываем его прежние байты как ведомость выдачи.
        const inspect=roles.get(request)!=='viewer'&&'nativeOrientation' in artifact&&
          artifact.nativeOrientation==='front-x-left-v1';
        const [result,audit]=await Promise.all([
          preview(data.snapshot,geometry,controller.signal),
          inspect?boringQueue.get({b3d:artifact.b3d,sha256:artifact.hashes.b3d},controller.signal):undefined,
        ]);
        if(controller.signal.aborted)return;
        titles.set(id+'/'+revision,result.title);
        return audit?{...result,panelSheet:linkSheet(audit.panelSheet,data.snapshot.result.scene.panels)}:result;
      }finally{reply.raw.off('close',cancel);}
    });

    routes.get<{Params:{id:string;rev:string;before:string}}>(root+'/:id/revisions/:rev/compare/:before',async(request,reply)=>{
      const session=open(uuid.parse(request.params.id)).session;
      const before=uuid.parse(request.params.before),after=uuid.parse(request.params.rev);
      const [a,b]=await Promise.all([before,after].map(id=>session.restore(id).catch(()=>undefined)));
      if(!a?.snapshot || !b?.snapshot)return missing(reply);
      const names=({result:{scene}}:Snapshot)=>new Map([...scene.panels,...scene.solids??[]].map(p=>[p.id,p.name]));
      const initial=names(a.snapshot),now=names(b.snapshot);
      const {added,removed,changed,unchanged}=compare(a.snapshot,b.snapshot);
      return {
        added:added.map(id=>({id,name:now.get(id)})),
        removed:removed.map(id=>({id,name:initial.get(id)})),
        changed:changed.map(({id,fields})=>({id,name:now.get(id),previousName:initial.get(id),fields})),
        unchanged:unchanged.length,
      };
    });

    routes.get<{Params:{id:string;rev:string}}>(root+'/:id/revisions/:rev/b3d',async(request,reply)=>{
      const id=uuid.parse(request.params.id), revision=uuid.parse(request.params.rev);
      const item=open(id);
      const scope={workspaceId,itemId:id};
      const log=await journal.read(scope);
      if(!(await item.session.revisions(log)).some(r=>r.id===revision))return missing(reply);
      // Только явное перепроектирование меняет выдачу этой редакции.
      // Обычная консультация не снимает ожидание, а прежние файлы остаются доступны.
      const closed=closedFor(log,revision);
      let bytes:Buffer|undefined;
      if(closed.some(({event:e})=>e.mountPending===true)){
        const last=closed.find(row=>row.event.mountPending===true||assemblyDecision(row))!.event;
        if(!last.assemblyCleared){
          const confirmed=last.mountPending?undefined:await publishedView(scope,revision,log).catch(()=>undefined);
          if(!confirmed?.file)return reply.code(409).send({error:'Монтаж этой редакции ещё не подтверждён. Завершите установку фурнитуры перед скачиванием.'});
          bytes=confirmed.file.b3d;
        }
      }
      bytes??=await item.download(revision);
      return reply.type('application/octet-stream')
        .header('Content-Disposition','attachment; filename="PERO-'+revision+'.b3d"').send(bytes);
    });
  });
}
