import { createHash, randomUUID } from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type { Message, UserMessage } from '@earendil-works/pi-ai';
import type { SessionArchive, TrialFile } from './archive.js';
import { installationReport } from './installation-report.js';
import {inspectRunnerSites} from './runner-measurement.js';
import { userMessage, type Input, type Questions } from './dialog.js';
import { JournalConflict, type Entry, type SessionJournal, type SessionKey } from './journal.js';
import { createDesigner, type Progress } from './loop.js';
import type {ScreenContext,WorkStage} from './screen-types.js';
import {ScreenViews} from './screen-views.js';
import type { Snapshot, Workspace } from './workspace.js';
import type { Library } from '../library/tools.js';
import type { Reference } from '../library/references.js';
import type { createProvider } from '../provider/agent.js';
import {readProviderIssue,type ProviderIssue} from '../provider/issue.js';

export class PauseConflict extends Error {
  constructor(){super('Очередь изменилась. Обновите историю изделия.');}
}
export class ScreenConflict extends Error {
  constructor(){super('Вариант на экране изменился. Проверьте выбранное изделие и повторите отправку.');}
}
type Command = {id:string; input:Input; mode:'now'|'queue'; userId:string; profile:string; baseRevisionId?:string; baseJobId?:string; screen?:ScreenContext;resumeJobId?:string};
type Revision = {id:string; parentId:string|null; jobId:string; seq:number};
type Posted = Omit<Command,'input'|'screen'> & {kind:'input'; digest:string; ref:string; join:string|null;
  input:Omit<Input,'images'> & {images?:{index:number;mimeType:string}[]}};
type Run = {kind:'start';jobId:string;id:string;cancelled?:boolean};
type End = {kind:'end';jobId:string;status:'cancelled'|'unknown'|'completed'|'questions'|'failed';
  answer?:string; hasAssembly?:boolean; assemblyCleared?:boolean; carriedJobId?:string; heldJobId?:string;
  issue?:ProviderIssue;
  providerPaused?:boolean;recoveryBlocked?:boolean;recoveryRef?:string;recoverySeq?:number;recoveryRevisionId?:string;
  recoveryInputs?:{id:string;index:number}[];
  mountPlanRef?:string;mountPending?:boolean;
  revisionId?:string; parentId?:string|null; ref?:string; questions?:Questions; discardPending?:boolean};
type Checkpoint = {kind:'checkpoint';jobId:string;ref:string;revisionId:string;stage?:WorkStage};
type Event = Posted | Run | End | Checkpoint | {kind:'stop';jobId:string} | {kind:'progress';jobId:string;activity:Progress};
type Job = SessionKey & {jobId:string;userId:string;profile:string;operation:'create'|'edit'};
type Execution=Run & {provider?:ReturnType<typeof createProvider>};
type Executor = {
  provider:(job:Job)=>ReturnType<typeof createProvider>;
  workspace:(previous?:Snapshot)=>Workspace;
};
type Services = {
  journal: Pick<SessionJournal,'append'|'read'>;
  archive: Pick<SessionArchive,'save'|'load'>;
  mayRun?:(scope:SessionKey,userId:string)=>Promise<boolean>;
  library?: Library;
  references?:readonly Reference[];
} & (Executor | {provider?:never;workspace?:never});
const controllers=new Map<string,()=>void>();

// Диагностика относится к конкретному вызову модели. Исключения самого
// исполнителя и пользовательская отмена не превращаются в отказ поставщика.
function failedEnd(jobId:string,provider?:Execution['provider'],cancelled=false):End{
  if(cancelled)return {kind:'end',jobId,status:'cancelled'};
  const issue=readProviderIssue(provider?.issue);
  return {kind:'end',jobId,status:provider?.unconfirmed?'unknown':'failed',...(issue&&{issue})};
}

function stageOf(trial?:TrialFile):WorkStage{
  return !trial?'shape':'hardware' in trial?'hardware':'joints' in trial?'joints':'runners';
}

type Branch={revisionId:string;jobId?:string};
function selectedBy(post:Posted|undefined,previous?:Branch):Branch|undefined{
  return post?.baseRevisionId?{revisionId:post.baseRevisionId,jobId:post.baseJobId}:previous;
}

function state(entries:Entry[]) {
  let visible:Branch|undefined;
  let active:Run|undefined;
  let turnSeq=0;
  let latest:End|undefined;
  let draft:Checkpoint|undefined;
  let draftSeq=0;
  let stop=false;
  let paused:string|undefined;
  const inputs=new Map<string,Posted>();
  const pausedRuns=new Map<string,End>();
  const points=new Map<number,Checkpoint>();
  const queue=new Map<string,Posted>();
  const unapplied:Posted[]=[];
  const revisions=new Map<string,Revision & {ref:string}>();
  const completed=new Map<string,End>();
  const calls=new Map<string,Set<string>>();
  let head:string|null=null;
  for (const row of entries) {
    const event=row.event as Event;
    if(event.kind==='start'||event.kind==='end')turnSeq=row.seq;
    switch(event.kind) {
      case 'input':
        inputs.set(event.id,event);
        if(!event.join){
          // Только явное решение по текущей паузе запускается перед теми,
          // кто уже ждал. Старые сообщения не подтверждают новый вызов.
          if(paused&&event.resumeJobId===paused&&pausedRuns.has(paused)){
            const waiting=[...queue.values()];
            queue.clear();
            queue.set(event.id,event);
            for(const p of waiting)queue.set(p.id,p);
          }else queue.set(event.id,event);
          paused=undefined;
        }
        break;
      case 'start': active=event; stop=!!event.cancelled; paused=undefined; queue.delete(event.id); break;
      case 'stop': if(event.jobId===active?.jobId) stop=true; break;
      case 'progress':
        if(event.activity.type==='tool_end'&&event.activity.ok&&
          ['assess_runner','join_panels','mount_hardware'].includes(event.activity.tool)){
          const ids=calls.get(event.jobId)??new Set<string>();
          ids.add(event.activity.id);
          calls.set(event.jobId,ids);
        }
        break;
      case 'checkpoint': draft=event; draftSeq=row.seq; points.set(row.seq,event); break;
      case 'end':
        if(event.discardPending){
          if(paused&&pausedRuns.has(paused)){
            const origin=selectedBy(unapplied[0],visible);
            latest=origin&&(origin.jobId?completed.get(origin.jobId):completed.get(revisions.get(origin.revisionId)?.jobId??''));
            visible=origin;
            head=origin?.revisionId??null;
            draft=undefined;
          }
          if(active?.jobId===event.jobId)active=undefined;
          queue.clear();
          unapplied.length=0;
          paused=undefined;
          break;
        }
        // Задание, уже стоявшее в очереди, не подтверждает повтор платного хода.
        if(event.status==='unknown' && active?.jobId===event.jobId)paused=event.jobId;
        if(event.status==='failed'&&event.providerPaused&&active?.jobId===event.jobId&&!event.ref){
          paused=event.jobId;
          pausedRuns.set(event.jobId,event);
        }
        if(event.ref){
          const id=event.revisionId;
          if(id&&event.status==='completed')completed.set(event.jobId,event);
          // У старых записей родитель не записан, поэтому восстанавливаем путь по порядку завершений.
          // Повторные ответы и вопросы об одной и той же сборке не сдвигают точку ответвления.
          if(id && event.status==='completed' && !revisions.has(id)){
            const parentId=event.parentId===undefined ? head : event.parentId;
            revisions.set(id,{id,parentId,jobId:event.jobId,seq:row.seq,ref:event.ref});
          }
          if(id && revisions.has(id))head=id;
          else if(event.parentId!==undefined)head=event.parentId;
          // У вопроса может быть свой закрытый снимок. Сопоставлять
          // пользовательский кадр нужно с доступным предком этой ветви.
          if(id&&event.status==='completed'){
            visible={revisionId:id,jobId:event.assemblyCleared?undefined:event.hasAssembly?event.jobId:event.carriedJobId};
          }else if(event.status==='questions'){
            const post=active&&inputs.get(active.id);
            visible=selectedBy(post,selectedBy(unapplied[0],visible));
            if(id&&revisions.has(id)){
              if(event.assemblyCleared)visible={revisionId:id};
              else if(event.carriedJobId&&completed.get(event.carriedJobId)?.revisionId===id)
                visible={revisionId:id,jobId:event.carriedJobId};
            }
          }
          latest=event;
          if(event.revisionId===draft?.revisionId)draft=undefined;
          unapplied.length=0;
        }else if(active?.jobId===event.jobId && event.status!=='cancelled'){
          // Предъявляем эти требования лишь со следующим заданием. Новый платный ход не создаём.
          if(inputs.get(active.id)?.baseRevisionId!==undefined)unapplied.length=0;
          const author=inputs.get(active.id)?.userId;
          unapplied.push(...Array.from(inputs.values()).filter(m=>m.id===active?.id ||
            (m.join===event.jobId && m.userId===author)));
        }
        if(event.jobId===active?.jobId)active=undefined;
        break;
    }
  }
  const branch=selectedBy(active&&inputs.get(active.id),selectedBy(unapplied[0],visible));
  const retry=paused??(active?inputs.get(active.id):queue.values().next().value)?.resumeJobId;
  const recovery=retry?pausedRuns.get(retry):undefined;
  return {seq:entries.at(-1)?.seq??0,turnSeq,branch,recovery,points,inputs,queue,active,latest,stop,paused,unapplied,draft,draftSeq,revisions,completed,calls,head};
}

type State=ReturnType<typeof state>;

function workingPoint(s:State){
  if(s.active&&s.draft?.jobId===s.active.jobId&&s.draftSeq>s.turnSeq)return s.draft;
  return s.recovery?.recoverySeq?s.points.get(s.recovery.recoverySeq):undefined;
}
type Write={key:string; event:Event};

function revision(s:State,id:string) {
  const found=s.revisions.get(id);
  if(!found)throw new Error('В этом изделии нет такой завершённой редакции.');
  return found;
}

// Работник выбирает профиль по разрешённому идентификатору, хранилище артефактов закрыто от браузера.
export class DesignSession {
  private readonly scope:SessionKey;
  constructor(scope:SessionKey,private readonly services:Services){this.scope=structuredClone(scope);}

  private async current() {return state(await this.services.journal.read(this.scope));}

  private async append(s:State,write:Write) {
    return this.services.journal.append(this.scope,s.seq,write.key,write.event);
  }

  private async update(decide:(s:State)=>Write|undefined) {
    for(;;) {
      const current=await this.current();
      const write=decide(current);
      if(!write)return;
      try { await this.append(current,write);return write.event; }
      catch(error) {if(!(error instanceof JournalConflict))throw error;}
    }
  }

  // Запись прогресса подтверждает показанные байты. Закрытая копия
  // содержит ещё историю Pi и роли установленных узлов для продолжения.
  private async recoveryData(s:State){
    const pause=s.recovery;
    if(!pause?.recoverySeq||!pause.recoveryRef||!pause.recoveryInputs)return;
    const point=s.points.get(pause.recoverySeq);
    if(!point?.stage||point.revisionId!==pause.recoveryRevisionId||
       (point.jobId!==pause.jobId&&point.jobId!==pause.heldJobId&&point.stage!=='shape'))return;
    const [frame,saved]=await Promise.all([point.ref,pause.recoveryRef].map(ref=>
      this.services.archive.load(this.scope,ref).catch(()=>undefined)));
    if(!saved?.snapshot||!frame?.snapshot||!saved.history.length||
       saved.snapshot.id!==point.revisionId||frame.snapshot.id!==point.revisionId||
       saved.snapshot.artifact.hashes.b3d!==frame.snapshot.artifact.hashes.b3d||
       stageOf(saved.trial)!==point.stage||saved.trial?.callId!==frame.trial?.callId||
       saved.trial?.sha256!==frame.trial?.sha256)return;
    if(saved.trial&&(!s.calls.get(point.jobId)?.has(saved.trial.callId)||pause.heldJobId!==point.jobId))return;
    return {...saved,snapshot:saved.snapshot};
  }

  private async readWorking(s:State,jobId:string,seq:number){
    if(s.stop)return;
    const point=workingPoint(s);
    if(!point?.stage||point.jobId!==jobId||s.points.get(seq)!==point)return;
    const data=s.recovery?.recoverySeq===seq?await this.recoveryData(s)
      :await this.services.archive.load(this.scope,point.ref).catch(()=>undefined);
    if(!data?.snapshot||data.snapshot.id!==point.revisionId)return;
    const {snapshot,trial}=data;
    if(point.stage!==stageOf(trial))return;
    if(trial&&!s.calls.get(jobId)?.has(trial.callId))return;
    return {snapshot,trial,stage:point.stage};
  }

  async working(jobId:string,seq:number) {
    return this.readWorking(await this.current(),jobId,seq);
  }

  private async verifyScreen(s:State,screen:ScreenContext,base?:string,job?:string) {
    const {source,sha256,revisionId,targetJobId,jobId}=screen;
    if(source==='working'){
      if(!jobId||!screen.checkpointSeq||base||job||targetJobId||screen.turnSeq!==s.turnSeq)
        throw new ScreenConflict();
      const data=await this.readWorking(s,jobId,screen.checkpointSeq);
      if(!data||data.snapshot.id!==revisionId||(data.trial?.sha256??data.snapshot.artifact.hashes.b3d)!==sha256)
        throw new ScreenConflict();
      return;
    }
    if(screen.checkpointSeq!==undefined)throw new ScreenConflict();
    if(screen.turnSeq!==s.turnSeq||base!==undefined&&base!==revisionId||
       base!==undefined&&job!==targetJobId||
       (source==='assembly'?(!jobId||jobId!==targetJobId):source!=='sketch'||jobId!==undefined))
      throw new ScreenConflict();
    if(!base&&(s.branch?.revisionId!==revisionId||targetJobId!==undefined&&s.branch.jobId!==targetJobId))
      throw new ScreenConflict();
    const visible=await this.restoreFrom(s,revisionId,targetJobId);
    // SessionArchive.load заново проверяет байты файла, его принадлежность
    // диалогу, редакцию, монтажную основу и внутреннюю контрольную сумму.
    const actual=source==='assembly'?visible.trial?.sha256:visible.snapshot?.artifact.hashes.b3d;
    if(!actual||actual!==sha256)throw new ScreenConflict();
  }

  async send(command:Command) {
    const {id,input,mode,userId,profile,baseRevisionId,baseJobId,resumeJobId,screen}=structuredClone(command);
    if(!id.trim() || id.length>200 || !userId.trim() || !profile.trim() || !['now','queue'].includes(mode))
      throw new Error('Проверьте реквизиты сообщения.');
    const msg=userMessage(input,Date.now());
    // Сохраняем прежний отпечаток команды без указания исходной редакции.
    const identity=[userId,profile,mode,msg.content];
    if(baseRevisionId!==undefined)identity.push(baseRevisionId);
    if(baseJobId!==undefined)identity.push(JSON.stringify({baseJobId}));
    if(resumeJobId!==undefined)identity.push(JSON.stringify({resumeJobId}));
    if(screen)identity.push(JSON.stringify({screen}));
    const digest=createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    function delivered(s:State){
      const previous=s.inputs.get(id);
      if(previous&&previous.digest!==digest)throw new Error('Номер сообщения уже использован для другого запроса.');
      return !!previous;
    }
    if(screen||baseRevisionId!==undefined||baseJobId!==undefined){
      const current=await this.current();
      if(delivered(current))return;
      if(baseJobId!==undefined&&baseRevisionId===undefined)
        throw new Error('В этом изделии нет такой завершённой редакции.');
      if(screen)await this.verifyScreen(current,screen,baseRevisionId,baseJobId);
      else if(baseRevisionId!==undefined){
        revision(current,baseRevisionId);
        if(baseJobId!==undefined)await this.restoreFrom(current,baseRevisionId,baseJobId);
      }
    }
    const {images,...rest}=input;
    const visible={...rest,images:images?.map(({mimeType},index)=>({index,mimeType}))};
    // Время доставки содержится в журнале. Повтор создаёт тот же адрес вложения.
    const ref=await this.services.archive.save(this.scope,{history:[{...msg,timestamp:0}],...(screen&&{screen})});
    await this.update(s=>{
      if(delivered(s))return;
      // Ход в другой вкладке мог начаться или завершиться во время чтения файла.
      if(screen&&(screen.turnSeq!==s.turnSeq||
        (screen.source==='working'&&(s.stop||!screen.checkpointSeq||workingPoint(s)!==s.points.get(screen.checkpointSeq)))||
        (!baseRevisionId&&!s.active&&!s.paused&&mode==='now'&&s.queue.size)))throw new ScreenConflict();
      // Повтор доставленного сообщения не возобновляет новую паузу. Для новых команд
      // сотрудник должен видеть именно тот остановленный ход, который будет продолжен.
      if(s.paused!==resumeJobId)throw new PauseConflict();
      if(s.paused&&s.recovery&&(s.recovery.recoveryBlocked||mode!=='now'||baseRevisionId!==undefined||baseJobId!==undefined||
          (screen&&screen.source!=='working')))throw new PauseConflict();
      const first=s.active && s.inputs.get(s.active.id);
      const join=baseRevisionId===undefined && mode==='now' && !s.stop && first?.profile===profile && first.userId===userId
        ? s.active?.jobId??null : null;
      return {key:'input/'+id,event:{kind:'input',id,profile,mode,userId,join,ref,digest,input:visible,baseRevisionId,baseJobId,...(s.recovery&&resumeJobId&&{resumeJobId})}};
    });
  }

  async events(after=0) {
    const rows=await this.services.journal.read(this.scope,after);
    return rows.map(({seq,at,event})=>{
      const {ref,digest,carriedJobId,heldJobId,mountPlanRef,recoveryRef,recoveryRevisionId,recoveryInputs,...visible}=event;
      return {seq,at,...visible,...(visible.kind==='end'&&visible.status!=='failed'&&!visible.hasAssembly&&carriedJobId?{assemblyJobId:carriedJobId}:{})};
    });
  }

  async image(id:string,index:number) {
    const post=(await this.current()).inputs.get(id);
    if(post && Number.isSafeInteger(index) && index>=0){
      const {content}=await this.readInput(post);
      if(Array.isArray(content)){
        const image=content.filter(c=>c.type==='image')[index];
        if(image)return image;
      }
    }
    throw new Error('Вложение недоступно.');
  }

  async draft() {
    const {draft}=await this.current();
    if(draft)return (await this.services.archive.load(this.scope,draft.ref)).snapshot;
  }

  async dispatchState(entries?:Entry[]):Promise<{active?:string;queued:boolean;paused?:boolean;pausedJobId?:string}> {
    const s=entries?state(entries):await this.current();
    return {active:s.active?.jobId,queued:!s.paused && s.queue.size>0,paused:!!s.paused,pausedJobId:s.paused};
  }

  async revisions(entries?:Entry[]):Promise<Revision[]> {
    const {revisions}=entries?state(entries):await this.current();
    return Array.from(revisions.values(),({ref,...record})=>record);
  }

  private async restoreFrom(s:State,revisionId?:string,baseJobId?:string) {
    const selected=baseJobId===undefined?undefined:s.completed.get(baseJobId);
    if(baseJobId!==undefined&&(!selected?.ref||selected.revisionId!==revisionId))
      throw new Error('В этом изделии нет такой завершённой редакции.');
    const ref=selected?.ref??(revisionId===undefined?s.latest?.ref:revision(s,revisionId).ref);
    if(!ref)return {history:[],snapshot:undefined};
    const data=await this.services.archive.load(this.scope,ref);
    if(baseJobId!==undefined&&(!data.trial||!s.calls.get(selected?.heldJobId??baseJobId)?.has(data.trial.callId)))
      throw new Error('В этом изделии нет такой завершённой редакции.');
    if(revisionId!==undefined && data.snapshot?.id!==revisionId)
      throw new Error('Архив не соответствует выбранной редакции.');
    return data;
  }

  async restore(revisionId?:string) {
    return this.restoreFrom(await this.current(),revisionId);
  }

  async stop(discardJobId?:string) {
    const initial=await this.current();
    if(initial.paused!==discardJobId)throw new PauseConflict();
    if(initial.paused){
      const jobId=randomUUID();
      const discarded=await this.update(s=>s.paused===initial.paused ?
        {key:'end/'+jobId,event:{kind:'end',jobId,status:'cancelled',discardPending:true}}:undefined);
      if(!discarded)throw new PauseConflict();
      return;
    }
    // Фиксируем номер команды до повторов CAS. Встречный старт не должен
    // переносить отмену на следующее изделие или на следующую правку.
    const id=initial.active?.id??initial.queue.keys().next().value;
    if(!id)return;
    const event=await this.update(s=>{
      if(s.active){
        if(s.active.id!==id || s.stop)return;
        const {jobId}=s.active;
        return {key:'stop/'+jobId,event:{kind:'stop',jobId}};
      }
      if(s.paused || s.queue.keys().next().value!==id)return;
      // До запуска резервируем команду уже остановленной. Даже при потере
      // соединения до end восстановление не отправит её провайдеру.
      const jobId=randomUUID();
      return {key:'start/'+jobId,event:{kind:'start',jobId,id,cancelled:true}};
    });
    if(event?.kind==='stop')controllers.get(event.jobId)?.();
    if(event?.kind==='start')await this.interruptLostWorker(event.jobId);
  }

  // Только для диспетчера после подтверждения потери процесса. Переподключение открывает events().
  async interruptLostWorker(jobId:string) {
    await this.update(s=>s.active?.jobId===jobId ?
      {key:'end/'+jobId,event:{kind:'end',jobId,status:s.stop?'cancelled':'unknown'}}:undefined);
    controllers.get(jobId)?.();
  }

  async work(signal?:AbortSignal) {
    if(!this.services.provider)throw new Error('В этом процессе нет исполнителя заданий.');
    while(!signal?.aborted) {
      const claimed=await this.update(s=>{
        if(signal?.aborted || s.active || s.paused)return;
        const next=s.queue.values().next().value;
        if(!next)return;
        const jobId=randomUUID();
        return {key:'start/'+jobId,event:{kind:'start',jobId,id:next.id}};
      });
      if(claimed?.kind!=='start')return;
      const execution:Execution={...claimed};
      try {await this.run(execution,this.services,signal);}
      catch {
        if(signal?.aborted)return;
        // Повтор записи в журнал после сбоя не делает исход отправки известным.
        const provider=execution.provider;
        const invalid=!provider&&!!(await this.current()).recovery;
        await this.update(s=>!signal?.aborted && s.active?.jobId===claimed.jobId ?
          {key:'end/'+claimed.jobId,event:invalid&&!s.stop
            ?{kind:'end',jobId:claimed.jobId,status:'failed',providerPaused:true,recoveryBlocked:true}
            :failedEnd(claimed.jobId,provider,s.stop)}:undefined);
        return;
      } finally {controllers.delete(claimed.jobId);}
    }
  }

  private async readInput(input:Posted,screens?:ScreenViews) {
    const {history,screen}=await this.services.archive.load(this.scope,input.ref);
    const msg=history[0];
    if(msg?.role!=='user')throw new Error('Сообщение недоступно.');
    screens?.attach(msg,screen);
    return msg;
  }

  private async mayRun(userId:string) {
    if(!this.services.mayRun)return true;
    try { return await this.services.mayRun({...this.scope},userId)===true; }
    catch { return false; }
  }

  private async run(execution:Execution,executor:Executor,signal?:AbortSignal) {
    const {jobId,id}=execution;
    const start=await this.current();
    if(signal?.aborted || start.active?.jobId!==jobId)return;
    const first=start.inputs.get(id)!;
    // Пока команда ждала, автор мог лишиться доступа. Отмена исключает её из повторной подачи.
    if(start.stop || !await this.mayRun(first.userId)){
      await this.update(s=>!signal?.aborted && s.active?.jobId===jobId ?
        {key:'end/'+jobId,event:{kind:'end',jobId,status:'cancelled'}}:undefined);
      return;
    }
    // После сбоя в журнале могли остаться невыполненные запросы других сотрудников.
    if(signal?.aborted)return;
    const previous=first.baseRevisionId===undefined ? start.unapplied : [];
    const authors=new Map([[first.userId,true]]);
    for(const {userId} of previous){
      if(!authors.has(userId))authors.set(userId,await this.mayRun(userId));
    }
    const pausing=start.recovery;
    const resumed=pausing?.recoverySeq?await this.recoveryData(start):undefined;
    // Если пропала исходная запись, повторно выполнять оплаченный ход
    // или отдавать другой контекст нельзя. Удерживаем паузу до отмены.
    if(pausing&&(pausing.recoverySeq!==undefined||pausing.recoveryRef!==undefined)&&!resumed){
      await this.update(s=>s.active?.jobId===jobId?{key:'end/'+jobId,
        event:{kind:'end',jobId,status:'failed',providerPaused:true,recoveryBlocked:true}}:undefined);
      return;
    }
    if(pausing&&previous.some(post=>!authors.get(post.userId))){
      await this.update(s=>s.active?.jobId===jobId?{key:'end/'+jobId,
        event:{kind:'end',jobId,status:'cancelled',discardPending:true}}:undefined);
      return;
    }
    const screens=new ScreenViews();
    const sent=new Map<UserMessage,string>();
    const consumed=new Set<string>();
    if(resumed){
      // Для кадра используем исходное вложение сотрудника, без записи
      // снимков интерфейса в текст диалога или в список референсов.
      for(const {id,index} of pausing!.recoveryInputs!){
        const post=previous.find(p=>p.id===id);
        const message=resumed.history[index];
        if(!post||consumed.has(id)||message?.role!=='user'||sent.has(message))throw new PauseConflict();
        const original=await this.services.archive.load(this.scope,post.ref);
        if(!isDeepStrictEqual(message,original.history[0]))throw new PauseConflict();
        screens.attach(message,original.screen);
        sent.set(message,id);
        consumed.add(id);
      }
    }
    const unapplied=previous.filter(m=>authors.get(m.userId)&&!consumed.has(m.id));
    const base=first.baseRevisionId??previous[0]?.baseRevisionId;
    const baseJob=first.baseJobId??previous[0]?.baseJobId;
    const prior=resumed??await this.restoreFrom(start,base,baseJob);
    // Вопросы и консультации не создают новую сборку. Привязка следует
    // за выбранной ветвью, даже если на той же редакции были другие варианты.
    const previousEnd=resumed?pausing:baseJob?start.completed.get(baseJob):base?start.completed.get(revision(start,base).jobId):start.latest;
    let sourceJob=prior.trial?previousEnd?.jobId:previousEnd?.carriedJobId;
    if(!sourceJob&&!previousEnd?.mountPending&&prior.snapshot&&!previousEnd?.hasAssembly&&!previousEnd?.assemblyCleared){
      // Архив до появления ссылок на варианты. Используем только явно
      // сохранённый результат монтажа из выбранной ветви переписки.
      for(const row of [...prior.history].reverse()){
        if(row.role!=='toolResult'||row.isError!==false||!['join_panels','mount_hardware','assess_runner'].includes(row.toolName))continue;
        if(row.content[0]?.type!=='text')continue;
        let result;
        try{result=JSON.parse(row.content[0].text);}catch{continue;}
        const sha=result?.sha256;
        if(result?.created!==true||typeof sha!=='string'||result.revisionId!==prior.snapshot.id)continue;
        const eligible=Array.from(start.completed.values()).filter(e=>e.ref&&e.revisionId===prior.snapshot!.id&&
          start.calls.get(e.jobId)?.has(row.toolCallId));
        if(eligible.length!==1)break;
        const archived=await this.services.archive.load(this.scope,eligible[0].ref!).catch(()=>undefined);
        if(archived?.trial?.callId===row.toolCallId&&archived.trial.sha256===sha)sourceJob=eligible[0].jobId;
        break;
      }
    }
    let priorTrial=prior.trial;
    // Изменяя раскладку, можно запросить уточнение. Для продолжения хранится
    // ссылка на проверенный источник назначений в том же изделии. Чужой
    // монтаж не выдаётся за файл только что пересчитанной геометрии.
    const retained=previousEnd?.mountPending?previousEnd.mountPlanRef:undefined;
    const plan=retained?await this.services.archive.load(this.scope,retained):undefined;
    if(previousEnd?.mountPending&&(!plan?.trial||!prior.snapshot||plan.trial.revisionId===prior.snapshot.id||
       prior.trial||sourceJob))throw new Error('Не удалось восстановить назначения фурнитуры.');
    let replan:{snapshot:Snapshot;trial:TrialFile}|undefined;
    if(!priorTrial&&sourceJob&&prior.snapshot){
      const inherited=await this.restoreFrom(start,prior.snapshot.id,sourceJob);
      if(inherited.trial?.sourceSha===prior.snapshot.artifact.hashes.b3d)priorTrial=inherited.trial;
    }
    if(signal?.aborted)return;
    const workspace=executor.workspace(prior.snapshot);
    const provider=executor.provider({...this.scope,userId:first.userId,profile:first.profile,jobId,
      operation:prior.snapshot?'edit':'create'});
    execution.provider=provider;
    let waiting:Questions|undefined;
    let imageCount=0;
    function remember(m:Message) {
      if(m.role==='user' && Array.isArray(m.content)){
        const n=m.content.filter(c=>c.type==='image').length;
        if(n)imageCount=n;
      }
    }
    prior.history.forEach(remember);
    const incoming:UserMessage[]=[];
    for(const input of [...unapplied,first]){
      const msg=await this.readInput(input,screens);
      sent.set(msg,input.id);
      incoming.push(msg);
      remember(msg);
    }
    const taken=new Set<string>();
    const pending=(s:State)=>Array.from(s.inputs.values()).filter(m=>
      m.join===jobId && m.userId===first.userId && !taken.has(m.id));
    const valid=(s:State)=>!signal?.aborted && s.active?.jobId===jobId && !s.stop;
    let cursor=start.seq;
    let trial:TrialFile|undefined;
    let progressFile:TrialFile|undefined;
    let lastView:{revisionId:string;stage:WorkStage;callId:string;sha256:string}|undefined;
    let removed=false;
    const held=resumed||previousEnd?.status==='questions'?previousEnd?.heldJobId:undefined;
    let attempted=false;
    let cleared=previousEnd?.assemblyCleared?prior.snapshot?.id:undefined;
    const agent=createDesigner({provider,workspace,history:prior.history,priorTrial:priorTrial??plan?.trial,library:this.services.library,screens,
      onReplan:(snapshot,trial)=>{replan={snapshot,trial};},
      onPlacement:file=>{progressFile=file;},
      onTrial:file=>{attempted=true;trial=file;if(file)cleared=undefined;else progressFile=undefined;},
      onClearAssembly:revisionId=>{attempted=true;cleared=revisionId;trial=progressFile=undefined;removed=true;},
      references:this.services.references,
      questions:[async questions=>{waiting=questions;},()=>({imageCount,hasModel:!!workspace.current})],
      onProgress:async activity=>{
        if(signal?.aborted)return;
        if(activity.type==='turn')waiting=undefined;
        // В обычном потоке токенов новый номер известен. Читаем историю только при конфликте.
        const key=randomUUID();
        for(;;) {
          try {
            cursor=(await this.services.journal.append(this.scope,cursor,key,{kind:'progress',jobId,activity})).seq;
            break;
          } catch(error) {
            if(!(error instanceof JournalConflict))throw error;
            const s=await this.current();
            if(!valid(s))return;
            cursor=s.seq;
          }
        }
        if(activity.type!=='tool_end'||!activity.ok)return;
        // Промежуточный объём не становится редакцией. При смене отделки
        // внутренние сверки дают только одну точку уже собранного изделия.
        const layer=progressFile?.callId===activity.id?progressFile:undefined;
        const built=activity.tool==='build_model'||activity.tool==='finish_panels';
        const clearedNow=removed&&activity.tool==='mount_hardware';
        if(!built&&!layer&&!clearedNow)return;
        const snapshot=workspace.current;
        if(!snapshot)throw new Error('Нет проверенной сборки.');
        const display=layer??(built&&trial?.revisionId===snapshot.id?trial:undefined);
        if(display&&display.revisionId!==snapshot.id)return;
        if(layer)progressFile=undefined;
        if(clearedNow)removed=false;
        // Проверка уже показанных байтов не меняет ни картинку, ни адрес
        // кадра, к которому сотрудник может прямо сейчас писать уточнение.
        const stage=stageOf(display);
        // Новую форму или явное снятие показываем всегда. Пропускаем
        // только повторное подтверждение одной и той же монтажной точки.
        if(display&&lastView?.revisionId===snapshot.id&&lastView.stage===stage&&lastView.sha256===display.sha256)return;
        const ref=await this.services.archive.save(this.scope,{history:[],snapshot,...(display&&{trial:display})});
        await this.update(s=>valid(s)?{key:'snapshot/'+randomUUID(),
          event:{kind:'checkpoint',jobId,ref,revisionId:snapshot.id,stage}}:undefined);
        lastView=display?{revisionId:snapshot.id,stage,callId:display.callId,sha256:display.sha256}:undefined;
      },
    });
    const abort=()=>agent.abort();
    controllers.set(jobId,abort);
    agent.beforeToolCall=async({assistantMessage})=>{
      const s=await this.current();
      if(!valid(s)) {agent.abort();return {block:true,reason:'Выполнение остановлено.'};}
      if(pending(s).length)return {block:true,reason:'Поступило уточнение. Пересмотри действие по новому сообщению.'};
      const calls=assistantMessage.content.filter(c=>c.type==='toolCall');
      if(calls.length>1 && calls.some(c=>c.name==='ask_user'))
        return {block:true,reason:'Вызови ask_user отдельным шагом, чтобы дождаться ответа.'};
      return;
    };
    const collect=async(s:State)=>{
      const messages:UserMessage[]=[];
      for(const post of pending(s)){
        const user=await this.readInput(post,screens);
        sent.set(user,post.id);
        remember(user);
        taken.add(post.id);
        messages.push(user);
      }
      return messages;
    };
    // Сохраняем согласованную границу завершённой операции Pi. Внутренние
    // примерки могут показываться во время расчёта, но не становятся выдачей.
    type Saved={seq:number;history:Message[];snapshot:Snapshot;trial?:TrialFile;
      plan?:typeof replan;cleared?:string;held?:string;carried?:string};
    let stable:Saved|undefined=resumed?{snapshot:resumed.snapshot,trial:resumed.trial,
      seq:pausing!.recoverySeq!,history:resumed.history,held,carried:previousEnd?.carriedJobId,cleared}:undefined;
    const capture=(s:State)=>{
      const point=s.draft;
      if(!point||point.jobId!==jobId||s.draftSeq<=s.turnSeq)return;
      const snapshot=workspace.current;
      if(!snapshot||point.revisionId!==snapshot.id||point.stage!==stageOf(trial))return;
      if(trial&&(!s.calls.get(jobId)?.has(trial.callId)||trial.callId!==lastView?.callId))return;
      if(!trial&&point.stage==='shape'&&priorTrial?.revisionId===snapshot.id&&cleared!==snapshot.id)return;
      const history=agent.state.messages.filter(m=>m.role!=='system');
      stable={seq:s.draftSeq,snapshot,trial,history,plan:replan,cleared,
        held:trial?jobId:undefined,
        carried:trial&&priorTrial?.revisionId===snapshot.id?held??sourceJob:undefined};
    };
    const pause=async()=>{
      const stop=failedEnd(jobId,provider);
      stop.providerPaused=true;
      if(stable){
        const {seq,snapshot,trial,history,plan,cleared,held,carried}=stable;
        stop.recoveryRef=await this.services.archive.save(this.scope,{history,snapshot,trial});
        stop.recoverySeq=seq;
        stop.recoveryRevisionId=snapshot.id;
        stop.recoveryInputs=history.flatMap((message,index)=>{
          const id=message.role==='user'?sent.get(message):undefined;
          return id?[{id,index}]:[];
        });
        stop.heldJobId=held;
        stop.carriedJobId=carried;
        if(!trial&&cleared===snapshot.id)stop.assemblyCleared=true;
        else if(!trial&&(plan||retained)){
          stop.mountPending=true;
          stop.mountPlanRef=plan?await this.services.archive.save(this.scope,{history:[],...plan}):retained;
        }
      }
      await this.update(s=>!signal?.aborted&&s.active?.jobId===jobId?
        {key:'end/'+jobId,event:s.stop?failedEnd(jobId,provider,true):stop}:undefined);
    };
    let declined=false;
    agent.subscribe(async event=>{
      if(event.type!=='turn_end')return;
      const s=await this.current();
      if(!valid(s) || provider.unconfirmed){agent.abort();return;}
      if(event.message.role==='assistant'&&event.message.stopReason==='error'){
        const issue=readProviderIssue(provider.issue);
        declined=!!issue&&issue.kind!=='configuration'&&issue.kind!=='ledger';
        return;
      }
      capture(s);
      for(const message of await collect(s))agent.steer(message);
    });

    // API и расчёт могут жить в разных процессах. Долгий запрос должен прерываться
    // и в отсутствие событий инструмента или токенов от поставщика.
    signal?.addEventListener('abort',abort,{once:true});
    let polling=false;
    const timer=setInterval(async ()=>{
      if(polling || signal?.aborted)return;
      polling=true;
      try{
        const updates=await this.services.journal.read(this.scope,cursor);
        if(updates.some(r=>r.event.jobId===jobId && ['stop','end'].includes(String(r.event.kind))))agent.abort();
      }catch{agent.abort();}
      finally{polling=false;}
    },350);
    try {
      let prompts=incoming;
      for(;;) {
        const current=await this.current();
        if(signal?.aborted || current.active?.jobId!==jobId)return;
        if(current.stop || provider.unconfirmed) {
          await this.update(s=>!signal?.aborted && s.active?.jobId===jobId?
            {key:'end/'+jobId,event:failedEnd(jobId,provider,s.stop)}:undefined);
          return;
        }
        if(declined){await pause();return;}
        // Охватываем уточнения, пришедшие между завершением Pi и фиксацией редакции.
        prompts.push(...await collect(current));
        if(signal?.aborted)return;
        if(prompts.length) {
          await agent.prompt(prompts);
          prompts=[];
          continue;
        }
        const history=agent.state.messages.filter(m=>m.role!=='system');
        const last=history.at(-1);
        const success=waiting ? last?.role==='toolResult' && !last.isError :
          last?.role==='assistant' && last.stopReason==='stop';
        const done:End=success?{kind:'end',jobId,status:'completed'}:failedEnd(jobId,provider);
        if(success){
          const snapshot=workspace.current;
          // Вопросы не публикуют B3D, но следующая правка должна работать
          // с тем же монтажом. Не возвращаем его при новой неудачной попытке.
          const keep=held&&!attempted&&priorTrial?.revisionId===snapshot?.id?priorTrial:undefined;
          const attachment=trial&&trial.revisionId===snapshot?.id?trial:keep;
          const installation=installationReport(snapshot,attachment,this.services.library?.hardware);
          const runnerSites=await inspectRunnerSites(snapshot,attachment,this.services.library?.runners,history);
          done.ref=await this.services.archive.save(this.scope,{snapshot,history,
            ...(attachment&&{trial:attachment}),...(installation&&{installation}),...(runnerSites&&{runnerSites})});
          if(attachment&&!waiting)done.hasAssembly=true;
          if(snapshot&&!attachment&&snapshot.id!==cleared&&(replan||retained)){
            done.mountPlanRef=replan?await this.services.archive.save(this.scope,{history:[],...replan}):retained;
            done.mountPending=true;
          }
          if(keep){
            done.heldJobId=held;
            done.carriedJobId=previousEnd?.carriedJobId;
          }else{
            if(attachment&&waiting)done.heldJobId=jobId;
            if(!attachment&&cleared&&cleared===snapshot?.id)done.assemblyCleared=true;
            else if(priorTrial&&sourceJob&&snapshot?.id===priorTrial.revisionId&&(!held||attachment))
              done.carriedJobId=held??sourceJob;
          }
          done.status=waiting?'questions':'completed';
          done.questions=waiting;
          if(last?.role==='assistant')done.answer=last.content.filter(c=>c.type==='text').map(c=>c.text).join('');
          if(snapshot){
            done.revisionId=snapshot.id;
            // Внутри одного хода за снимком может идти ещё один черновик. У открываемой
            // редакции родитель — исходная видимая версия хода. Цепочка снимков остаётся в архиве.
            const known=start.revisions.get(snapshot.id);
            done.parentId=known ? known.parentId : base??start.head;
          }
        }
        if(signal?.aborted)return;
        try {await this.append(current,{key:'end/'+jobId,event:done});return;}
        catch(error){if(!(error instanceof JournalConflict))throw error;}
      }
    } finally {
      clearInterval(timer);
      signal?.removeEventListener('abort',abort);
    }
  }
}
