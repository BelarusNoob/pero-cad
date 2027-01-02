import {memo} from 'react';
import {ArrowUpRight,Clock3,PenLine,TriangleAlert} from 'lucide-react';
import type {ChatProps,EventRow} from '../../live/types';
import type {conversation} from '../../live/ChatThread';
import {ChatText,displayText} from '../../live/ChatText';
import {RunnerMeasurements} from '../../live/RunnerMeasurements';
import {assemblyLabel} from '../../live/assembly';
import {ActionsSummary} from './ActionsSummary';
import {Findings} from './Findings';
import {VersionCard} from './VersionCard';

import {Questions,type Answers} from './Questions';
const reasons:Record<NonNullable<EventRow['issue']>['kind'],string>={
  authentication:'Сервис ИИ не принял данные для подключения. Попросите администратора проверить доступ.',
  access:'Сервис ИИ отказал студии в доступе к модели.',
  region:'Сервис ИИ недоступен в этом регионе.',
  quota:'Лимит использования сервиса ИИ исчерпан. Обратитесь к администратору.',
  rate:'Сервис ИИ получил слишком много запросов. Подождите немного.',
  context:'Объём данных превысил предел выбранной модели ИИ.',
  output:'Ответ ИИ достиг ограничения по длине и прервался.',
  request:'Сервис ИИ отклонил запрос студии.',
  unavailable:'Сервис ИИ сейчас недоступен.',
  timeout:'Истекло время ожидания ответа ИИ.',
  stream:'Передача ответа ИИ прервалась.',
  network:'Прервалась связь с сервисом ИИ.',
  invalid:'Студия не смогла проверить ответ ИИ.',
  configuration:'Подключение к ИИ не настроено. Попросите администратора проверить настройки.',
  ledger:'Студия не смогла учесть расходы на ИИ. Обратитесь к администратору.',
};

function Failure({end,saved}:{end:EventRow;saved:boolean}){
  if(end.status==='cancelled'){
    const text=end.discardPending?'Очередь отменена.'+(saved?' Сохранённые редакции доступны.':''):
      'Работа остановлена.'+(saved?' Последняя сохранённая редакция доступна.':'');
    return <p className="lc-failure">{text}</p>;
  }
  const unknown=end.status==='unknown';
  const hint=unknown?'Исход запроса неизвестен, повторно он не отправлялся.':
    saved&&!end.providerPaused?'Вы можете продолжить с последней сохранённой редакции.':'';
  // В диагностике нет текста ответа, адреса сервиса и служебных заголовков.
  const {issue}=end,code=issue?.httpStatus;
  if(!issue||typeof issue.kind!=='string'||!Object.hasOwn(reasons,issue.kind)||
     Object.keys(issue).some(k=>k!=='kind'&&k!=='httpStatus')||
     code!==undefined&&(!Number.isInteger(code)||code<400||code>599)){
    const text=unknown?'Связь прервалась.':'Не удалось завершить задание.';
    return <p className="lc-failure">{text}{hint&&' '+hint}</p>;
  }
  return <div role="alert" className="lc-provider-issue">
    <TriangleAlert size={17} aria-hidden="true"/>
    <div>
      <strong>{reasons[issue.kind]}</strong>
      {hint&&<p>{hint}</p>}
      {code!==undefined&&<small>HTTP {code}</small>}
    </div>
  </div>;
}

type PhotoView = (source:string)=>void;

function UserMessage({event,queued,view,chat,versions}:{
  event:EventRow;queued:boolean;view:PhotoView;chat:ChatProps;versions:Map<string,number>;
}) {
  const {input,id,baseRevisionId}=event;
  const base=baseRevisionId && versions.get(baseRevisionId);
  return (
    <article className="lc-user" data-seq={event.seq} aria-label="Ваше сообщение">
      {queued && <div className="lc-caption"><Clock3 size={14}/>В очереди</div>}
      {base && <button className="lc-base" disabled={!!chat.recovery} onClick={()=>event.baseJobId&&chat.onPreview
        ?chat.onPreview({revisionId:baseRevisionId!,jobId:event.baseJobId}):chat.onRevision(baseRevisionId!)}>
        {event.baseJobId?'Из сборки версии':'Из версии'} {base}<ArrowUpRight size={14}/></button>}
      {input?.images?.length && id ? <div className="lc-pictures">
        {input.images.map(({index})=>{
          const url=chat.imageUrl(id,index);
          return <button type="button" key={index} onClick={()=>view(url)}>
            <img src={url} alt={'Вложение '+(index+1)} loading="lazy" />
          </button>;
        })}
      </div>:null}
      {input?.text && <p>{displayText(input.text)}</p>}
      {input?.answers?.map((row,i)=><div className="lc-citation" key={i}>
        <span>{displayText(row.question)}</span><p>{displayText(row.answer)}</p>
      </div>)}
      {input?.notes?.map((note,i)=>{
        const rev=versions.get(note.revisionId);
        return <div className="lc-citation" key={i}>
          <button disabled={!!chat.recovery} onClick={()=>chat.onRevision(note.revisionId)}>
            <PenLine size={13}/>{displayText(chat.partLabel?.(note.partId,note.revisionId) || 'Пометка к детали')}
            {rev && <small>Версия {rev}</small>}
          </button>
          {note.text!==input.text && <p>{displayText(note.text)}</p>}
        </div>;
      })}
    </article>
  );
}

type Entry=ReturnType<typeof conversation>['messages'][number];
export type MessageProps={
  m:Entry;chat:ChatProps;versions:Map<string,number>;firstVersion?:number;
  multiple:boolean;inspectionSeq?:number;interactive:boolean;answers:Answers;
  change:(seq:number,answers:Answers)=>void;view:PhotoView;apply?:()=>void;
};

// Журнал только дополняется. При опросе conversation заново создаёт объекты,
// но номер и исходное событие завершённого хода остаются теми же.
export function sameEntry(a:Entry,b:Entry){
  if(a.seq!==b.seq)return false;
  if(a.kind==='user'||b.kind==='user')
    return a.kind==='user'&&b.kind==='user'&&a.event===b.event&&a.queued===b.queued;
  if(a.jobId!==b.jobId||a.end!==b.end||a.imageId!==b.imageId||a.measurementJobId!==b.measurementJobId||
    a.jointAssembly!==b.jointAssembly||a.runnerMeasurements!==b.runnerMeasurements)return false;
  if(a.end)return true;
  return a.text===b.text&&a.stopping===b.stopping&&a.steps.length===b.steps.length&&a.steps.every((step,i)=>{
    const next=b.steps[i];
    return step.id===next.id&&step.ok===next.ok&&step.label===next.label&&step.durationMs===next.durationMs;
  });
}

export function sameMessage(a:MessageProps,b:MessageProps){
  const x=a.chat,y=b.chat,m=a.m;
  if(!sameEntry(m,b.m)||x.itemId!==y.itemId||!!x.recovery!==!!y.recovery||x.onRevision!==y.onRevision||
    x.onPreview!==y.onPreview||a.view!==b.view)return false;
  if(m.kind==='user'){
    const {input,baseRevisionId}=m.event;
    if(input?.images?.length&&x.imageUrl!==y.imageUrl)return false;
    if(baseRevisionId&&a.versions.get(baseRevisionId)!==b.versions.get(baseRevisionId))return false;
    return !input?.notes?.length||x.partLabel===y.partLabel&&
      input.notes.every(n=>a.versions.get(n.revisionId)===b.versions.get(n.revisionId));
  }
  const end=m.end;
  if(!end)return true;
  if(a.multiple!==b.multiple||a.inspectionSeq!==b.inspectionSeq||a.interactive!==b.interactive||
    (a.firstVersion!==undefined&&a.firstVersion<end.seq)!==(b.firstVersion!==undefined&&b.firstVersion<end.seq))return false;
  if(a.interactive&&(a.answers!==b.answers||a.change!==b.change||a.apply!==b.apply||x.sending!==y.sending||x.onView!==y.onView||x.imageUrl!==y.imageUrl))return false;
  if((x.findings?.seq===end.seq||y.findings?.seq===end.seq)&&x.findings!==y.findings)return false;
  if(end.revisionId&&(a.versions.get(end.revisionId)!==b.versions.get(end.revisionId)||x.revisions!==y.revisions||
    x.assemblyJobId!==y.assemblyJobId||x.version!==y.version||
    (x.assemblyJobId===(m.measurementJobId??m.jobId)&&x.inspection!==y.inspection)))return false;
  return true;
}

export const Message=memo(function Message({m,chat,versions,firstVersion,multiple,inspectionSeq,interactive,answers,view,change,apply}:MessageProps){
  const {events,recovery}=chat;
  if(m.kind==='user')return <UserMessage chat={chat} versions={versions} event={m.event} view={view} queued={m.queued}/>;
  const end=m.end;
  const failure=end?.status==='failed'||end?.status==='unknown'||end?.status==='cancelled';
  const content=failure?'':end?.answer ?? (!end || end.status==='questions'?m.text:'');
  const rev=end?.revisionId && versions.get(end.revisionId);
  const revisionId=end?.revisionId;
  const revision=rev?chat.revisions?.[rev-1]:undefined;
  const parent=revision?.parentId??end?.parentId;
  const jobId=end?.hasAssembly?m.jobId:end?.assemblyJobId;
  const reportJob=m.measurementJobId??m.jobId;
  const target=revisionId&&jobId&&chat.onPreview?{revisionId,jobId}:undefined;
  const variant=target&&multiple?assemblyLabel(events,target):undefined;
  const openVersion=(id:string)=>target?chat.onPreview?.(target):chat.onRevision(id);
  return <article className="lc-reply" data-seq={m.seq} aria-label="Ответ агента">
    <ActionsSummary reply={m}/>
    {content && <ChatText text={content}/>}
    {end&&content&&/b3d|скачив|скачать|выдач/iu.test(content)&&<p className="thread-file-note" role="note">
      Доступность файла определяется текущим статусом проверки этой сборки.
    </p>}
    {(m.runnerMeasurements||m.jointAssembly||end?.hasAssembly) && rev && end?.revisionId && !end.assemblyCleared &&
      <RunnerMeasurements jointAssembly={m.jointAssembly} label={assemblyLabel(events,{revisionId:end.revisionId,jobId:reportJob})}
      inspectionSeq={inspectionSeq} showing={chat.assemblyJobId===reportJob}
      inspection={chat.assemblyJobId===reportJob?chat.inspection:undefined}
      onPreview={!recovery&&chat.onPreview?(sha256)=>chat.onPreview?.({revisionId:end.revisionId!,jobId:reportJob,sha256}):undefined}
      key={chat.itemId+'/'+reportJob+'/'+end.revisionId} itemId={chat.itemId} jobId={reportJob}
      revisionId={end.revisionId} number={rev} current={!!recovery||(target?target.jobId===chat.assemblyJobId:rev===chat.version)}
      onRevision={openVersion}/>}
    {!failure&&end?.questions && <Questions key={end.seq} list={end.questions} interactive={interactive} apply={apply}
      imageId={m.imageId} imageUrl={chat.imageUrl} onView={chat.onView} sending={chat.sending} view={view} values={answers}
      change={next=>change(end.seq,next)}/>}
    {failure&&<Failure end={end} saved={firstVersion!==undefined&&firstVersion<end.seq}/>}
    {!recovery&&rev&&revisionId&&end?.status==='completed'&&(!revision||end.seq===revision.seq||end.hasAssembly)&&
      <VersionCard itemId={chat.itemId} revisionId={revisionId} jobId={jobId} number={rev} entry={end}
        parent={parent?versions.get(parent):undefined} variant={variant}
        current={chat.version===rev&&(jobId?chat.assemblyJobId===jobId:!chat.assemblyJobId)}
        onRevision={chat.onRevision} onPreview={chat.onPreview}/>}
    {chat.findings&&chat.findings.seq===end?.seq&&<Findings compact
      artifact={chat.findings.artifact} onInspect={chat.findings.onInspect}/>}
  </article>;
},sameMessage);
