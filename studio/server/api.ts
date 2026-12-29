import type { FastifyInstance, FastifyReply } from 'fastify';
import sharp from 'sharp';
import { z } from 'zod';
import { userMessage } from '../agent/dialog.js';
import { compare } from '../agent/compare.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { registerViewer } from './viewer.js';
import { SessionArchive } from '../agent/archive.js';
import { SessionJournal } from '../agent/journal.js';
import { openItem, type StudioBackend } from '../agent/service.js';
import type { Snapshot } from '../agent/workspace.js';

type Service = {
  workspaceId: string;
  userId: string;
  backend: StudioBackend;
  profiles: { id: string; title: string; reasoning?: string }[];
  onReport?: () => Promise<void>;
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
const message = z.object({
  id: messageId,
  profile: z.string(),
  mode: z.enum(['now','queue']),
  baseRevisionId: uuid.optional(),
  input: z.object({
    text: z.string().optional(),
    images: z.array(z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() }).strict()).optional(),
    notes: z.array(note).optional(), answers: z.array(answer).optional(),
  }).strict(),
}).strict();

// В журнале хранятся и служебные поля. На клиент передаём только разрешённую часть событий.
const eventRow = z.object({
  seq:z.number(), at:z.string(), kind:z.enum(['input','start','stop','progress','checkpoint','end']),
  id:z.string().optional(), jobId:z.string().optional(), profile:z.string().optional(),
  mode:z.enum(['now','queue']).optional(), status:z.string().optional(), answer:z.string().optional(),
  revisionId:z.string().optional(), parentId:z.string().nullable().optional(), baseRevisionId:z.string().optional(),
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

function preview({artifact:{ scene, issues, glb, hashes }}: Snapshot) {
  const materials = new Map(scene.materials.map(m=>[m.id,m]));
  const parts = [...scene.panels,...scene.solids??[]].map(p=>{
    const finish = materials.get(p.materialId);
    if (!finish || !p.sourcePartId) throw new Error('Нарушена связь детали с моделью.');
    return { id:p.id, sourceId:p.sourcePartId, name:p.name, material:finish.name,
      materialId:p.materialId, color:finish.color, min:p.min, max:p.max };
  });
  const motions = (scene.motions??[]).map(({id,label,kind,base,tracks})=>({
    id,label,kind,base:base??0,
    tracks:tracks.map(t=>t.type==='slide'
      ? {type:t.type,partIds:t.partIds,offset:t.offset}
      : {type:t.type,partIds:t.partIds,pivot:t.pivot,axis:t.axis,angleDegrees:t.angleDegrees}),
  }));
  return { title:scene.name, bounds:scene.bounds, parts, motions, issues,
    glb:glb.toString('base64'), b3d:'', sha256:hashes.b3d };
}

async function imageBytes(image: {mimeType:string;data:string}) {
  const format=formats.get(image.mimeType);
  if(!format) return;
  const bytes=Buffer.from(image.data,'base64');
  if(bytes.toString('base64')!==image.data) return;
  const meta=await sharp(bytes).metadata().catch(()=>undefined);
  if(meta?.format===format && meta.width && meta.height)return bytes;
}

type Row = {item_id:string;title:string|null;revision:string|null;updated:Date};
const listing = `
  WITH initial AS (
    SELECT DISTINCT ON (item_id) item_id, coalesce(event->'input'->>'text',event->>'text') AS title
    FROM studio_session_events WHERE workspace_id=$1 AND event->>'kind'='input'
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

/** Идентификаторы пользователя и рабочей области задаёт авторизованный сервер, не тело запроса. */
export function registerApi(app:FastifyInstance, service:Service) {
  const {workspaceId,userId,backend}=service;
  const profiles=service.profiles.map(({id,title,reasoning})=>({id,title,reasoning}));
  const titles=new Map<string,string>();
  const archive=new SessionArchive(backend.privateArchive);
  const journal=new SessionJournal(backend.pool);
  const root='/studio-api/items';
  const directory=createHash('sha256').update(workspaceId).digest('hex');
  registerViewer(app,{root:join(backend.privateArchive,'incoming',directory),skpConverter:service.skpConverter});
  const open=(itemId:string)=>openItem({workspaceId,itemId},backend);
  const workers=new Set<Promise<void>>();
  const run=(item:ReturnType<typeof open>)=>{
    const job=item.work()
      .then(()=>service.onReport?.())
      .catch(()=>{app.log.error('Не удалось завершить задание студии или выгрузить расходы.');})
      .finally(()=>workers.delete(job));
    workers.add(job);
  };

  app.register(async routes=>{
    routes.addHook('onClose',async()=>{await Promise.allSettled([...workers]);});
    routes.setErrorHandler((error,_,reply)=>{
      const code=error instanceof Error && 'statusCode' in error ? error.statusCode:undefined;
      if(code===413)return reply.code(413).send({error:'Вложения слишком велики. Уменьшите изображения.'});
      if(code===400 || code===415 || error instanceof z.ZodError)return invalid(reply);
      return reply.code(500).send({error:'Не удалось обработать запрос студии.'});
    });

    routes.get(root,async()=>{
      const {rows}=await backend.pool.query<Row>(listing,[workspaceId]);
      const items=rows.filter(row=>uuid.safeParse(row.item_id).success).map(row=>{
        const caption=titles.get(row.item_id+'/'+row.revision) ?? row.title?.trim().replace(/\s+/gu,' ').slice(0,100);
        return {id:row.item_id, title:caption||'Изделие по фото',updatedAt:row.updated.toISOString()};
      });
      return {items,profiles};
    });

    routes.get<{Params:{id:string};Querystring:{after?:string}}>(root+'/:id',async request=>{
      const itemId=uuid.parse(request.params.id);
      const scope={workspaceId,itemId};
      const session=open(itemId).session;
      const after=index.parse(request.query.after??'0');
      const log=await journal.read(scope);
      const queued=new Set<unknown>();
      let running=false;
      const events=[];
      for(const {seq,at,event:row} of log){
        if(row.kind==='input' && !row.join)queued.add(row.id);
        if(row.kind==='start'){queued.delete(row.id);running=true;}
        if(row.kind==='end')running=false;
        if(seq<=after)continue;
        if(row.kind==='input' && !row.input){
          // В ранних журналах метаданные вложений были только в отдельном сообщении архива.
          const saved=typeof row.ref==='string' ? await archive.load(scope,row.ref).catch(()=>undefined) : undefined;
          const original=saved?.history[0];
          const images=original?.role==='user' && Array.isArray(original.content)
            ? original.content.filter(p=>p.type==='image').map(({mimeType},index)=>({index,mimeType})) : undefined;
          row.input={text:row.text,images};
        }
        events.push(eventRow.parse({...row,seq,at}));
      }
      return {events,revisions:await session.revisions(),active:running||queued.size>0};
    });

    routes.post<{Params:{id:string}}>(root+'/:id/messages',async(request,reply)=>{
      const item=open(uuid.parse(request.params.id));
      const data=message.parse(request.body);
      if(!profiles.some(p=>p.id===data.profile))return invalid(reply);
      try {userMessage(data.input,Date.now());} catch {return invalid(reply);}
      for(const image of data.input.images??[])if(!await imageBytes(image))return invalid(reply);
      for(const revision of new Set(data.input.notes?.map(n=>n.revisionId))){
        const previous=await item.session.restore(revision).catch(()=>undefined);
        if(!previous?.snapshot)return missing(reply);
        const {panels,solids}=previous.snapshot.result.scene;
        const ids=new Set([...panels,...solids??[]].map(p=>p.id));
        if(data.input.notes?.some(n=>n.revisionId===revision && !ids.has(n.partId)))return invalid(reply);
      }
      try {await item.session.send({...data,userId});}
      catch(error){
        if(error instanceof Error && error.message==='Номер сообщения уже использован для другого запроса.')
          return reply.code(409).send({error:'Сообщение с таким номером уже было отправлено.'});
        if(error instanceof Error && error.message==='В этом изделии нет такой завершённой редакции.')return missing(reply);
        throw error;
      }
      run(item);
      return reply.code(202).send({ok:true});
    });

    routes.post<{Params:{id:string}}>(root+'/:id/stop',async(request,reply)=>{
      const session=open(uuid.parse(request.params.id)).session;
      if(!(await session.events()).length)return missing(reply);
      await session.stop();
      return {ok:true};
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
      const result=preview(data.snapshot);
      titles.set(id+'/'+revision,result.title);
      return result;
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
      if(!(await item.session.revisions()).some(r=>r.id===revision))return missing(reply);
      const bytes=await item.download(revision);
      return reply.type('application/octet-stream')
        .header('Content-Disposition','attachment; filename="PERO-'+revision+'.b3d"').send(bytes);
    });
  });
}
