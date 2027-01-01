import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import {Chat} from '../../apps/frontend/src/live/Chat.js';
import {recoveryFor,recoveryScreen,resumeRequest} from '../../apps/frontend/src/live/recovery.js';
import {prepareSend} from '../../apps/frontend/src/live/state.js';
import type {WorkingView} from '../../apps/frontend/src/live/assembly.js';
import type {ChatProps,EventRow} from '../../apps/frontend/src/live/types.js';

const row=(seq:number,value:Omit<EventRow,'seq'|'at'>):EventRow=>({...value,seq,at:''});
const failed=(seq:number,jobId:string,recoverySeq?:number)=>row(seq,{kind:'end',jobId,status:'failed',
  issue:{kind:'unavailable',httpStatus:503},providerPaused:true,recoverySeq});
const input=(seq:number,id:string,resumeJobId?:string)=>row(seq,{kind:'input',id,resumeJobId,mode:'now',join:null,input:{text:'Продолжить'}});
const start=(seq:number,id:string,jobId:string)=>row(seq,{kind:'start',id,jobId});
const older=[
  row(1,{kind:'end',jobId:'original',status:'completed',revisionId:'A',hasAssembly:true}),
  row(2,{kind:'end',jobId:'other',status:'completed',revisionId:'B',hasAssembly:true}),
];
const branch=[...older,{...input(3,'change'),baseRevisionId:'A',baseJobId:'original'},start(4,'change','one')];
const point=row(5,{kind:'checkpoint',jobId:'one',revisionId:'new',stage:'joints'});
const queue=row(6,{kind:'input',id:'later',mode:'queue',join:null,input:{text:'Другая задача'}});
const paused=[...branch,point,queue,failed(7,'one',5)];
const waiting=[...paused,input(8,'confirm','one')];
const active=[...waiting,start(9,'confirm','two')];
const again=[...active,failed(10,'two',5)];
const resumed=[...again,input(11,'again','two'),start(12,'again','three')];
const live={jobId:'one',revisionId:'new',stage:'joints' as const,checkpointSeq:5};
const artifact:WorkingView={...live,title:'Рабочая',glb:'mesh',sha256:'c'.repeat(64),b3d:'',sourceFormat:'b3d',
  parts:[{id:'one',sourceId:'a',name:'Деталь',min:[0,0,0],max:[1,1,1],material:'Материал',color:'#abcdef'}],
  issues:[],motions:[],bounds:{min:[0,0,0],max:[1,1,1]}};
const frame={grid:false,xray:true,dimensions:true};
const origin={revisionId:'A',jobId:'original'};

it('держит рабочую точку именно своего хода через очередь, перезагрузку и два отказа',()=>{
  expect(recoveryFor(paused,'one',false)).toMatchObject({phase:'paused',jobId:'one',turnSeq:7,checkpoint:live,origin});
  expect(recoveryFor(waiting,undefined,true)).toMatchObject({phase:'waiting',checkpoint:live,origin});
  expect(recoveryFor(active,undefined,true)).toMatchObject({phase:'active',checkpoint:live,turnSeq:9,origin});
  expect(recoveryFor(again,'two',false)).toMatchObject({phase:'paused',jobId:'two',checkpoint:live,turnSeq:10,origin});
  expect(recoveryFor(resumed,undefined,true)).toMatchObject({phase:'active',checkpoint:live,turnSeq:12,origin});
  const update=row(13,{...point,jobId:'three',stage:'hardware'});
  const next=[...resumed,update];
  expect(recoveryFor(next,undefined,true)).toMatchObject({phase:'active',held:live,
    checkpoint:{jobId:'three',revisionId:'new',stage:'hardware',checkpointSeq:13}});
  expect(recoveryFor([...next,row(14,{kind:'end',status:'completed',revisionId:'new',jobId:'three'})],undefined,false)).toBeUndefined();
  expect(recoveryFor([...paused,row(8,{kind:'end',jobId:'discard',status:'cancelled',discardPending:true})],undefined,false)).toBeUndefined();
});

it('показывает указанную устойчивую точку хода, даже когда последний шаг неполный',()=>{
  const shape=row(5,{...point,stage:'shape'});
  const runners=row(6,{...point,stage:'runners'});
  const stable=[...branch,shape,runners,failed(7,'one',5)];
  expect(recoveryFor(stable,'one',false)).toMatchObject({phase:'paused',checkpoint:{...live,stage:'shape'}});
  const second=[...stable,input(8,'confirm','one'),start(9,'confirm','two')];
  expect(recoveryFor([...second,failed(10,'two',5)],'two',false)?.checkpoint?.stage).toBe('shape');
  // Тот же job когда-то показывал частичную сборку, но она не была унаследована.
  expect(recoveryFor([...second,failed(10,'two',6)],'two',false)?.checkpoint).toBeUndefined();
});

it('не восстанавливает чужую точку и не подменяет неизвестный исход отказом',()=>{
  const legacy={...paused.at(-1)!,providerPaused:undefined};
  for(const end of [legacy,{...legacy,status:'unknown' as const},{...failed(7,'one',5),status:'unknown' as const}])
    expect(recoveryFor([...branch,point,queue,end],'one',false)).toBeUndefined();
  for(const list of [
    [...branch,{...point,jobId:'different'},queue,failed(7,'one',5)],
    [...branch,{...point,stage:undefined},queue,failed(7,'one',5)],
    [...branch,point,queue,failed(7,'one',6)],
    [...branch,point,queue,failed(7,'one',99)],
    [...paused,input(8,'confirm','different'),start(9,'confirm','two'),failed(10,'two',5)],
  ]){
    const pausedJob=list.at(-1)!.jobId!;
    const flow=recoveryFor(list,pausedJob,false);
    expect(flow?.checkpoint).toBeUndefined();
    expect(()=>resumeRequest(list,pausedJob,{text:'Продолжить'},'demo')).toThrow();
  }
  expect(()=>resumeRequest(paused,'two',{text:'Продолжить'},'demo')).toThrow();
  expect(()=>resumeRequest(active,'one',{text:'Продолжить'},'demo')).toThrow();
  expect(recoveryFor([...waiting,start(9,'later','unrelated')],undefined,true)?.checkpoint).toBeUndefined();
});

it('передаёт только вид рабочей точки, не ставит опубликованную сборку родителем, учитывает актуальный turnSeq',()=>{
  const capture=vi.fn(()=>frame),message={text:'Сделай ручку темнее'};
  const envelope=resumeRequest(again,'two',message,'demo',{working:artifact,capture});
  const body=JSON.parse(envelope.body);
  expect(body).toEqual({id:envelope.id,input:message,mode:'now',profile:'demo',resumeJobId:'two',screen:{
    source:'working',jobId:'one',revisionId:'new',checkpointSeq:5,sha256:artifact.sha256,turnSeq:10,frame,
  }});
  expect(capture).toHaveBeenCalledWith(artifact);
  const started=recoveryFor(resumed,undefined,true);
  expect(recoveryScreen(started,artifact)?.turnSeq).toBe(12);
  for(const wrong of [{jobId:'two'},{stage:'shape' as const},{checkpointSeq:7},{revisionId:'old'},{sha256:'bad'}]){
    expect(recoveryScreen(started,{...artifact,...wrong})).toBeUndefined();
  }
  expect(resumeRequest(again,'two',message,'demo',{previous:envelope}).body).toBe(envelope.body);
  const foreign=prepareSend({input:message,mode:'now',profile:'demo',resumeJobId:'one'},()=>({baseRevisionId:'B',baseJobId:'other'}));
  expect(resumeRequest(again,'two',message,'demo',{previous:foreign}).id).not.toBe(foreign.id);
});

it('если результата ещё нет, запрос остаётся на начальной ветке без подстановки кадра',()=>{
  const refusal=[...branch,failed(5,'one')];
  expect(recoveryFor(refusal,'one',false)).toMatchObject({phase:'paused',jobId:'one',origin});
  const capture=vi.fn(()=>frame);
  const data=resumeRequest(refusal,'one',{text:'Повторить запрос'},'demo',{working:artifact,capture});
  expect(JSON.parse(data.body)).toEqual({id:data.id,profile:'demo',input:{text:'Повторить запрос'},mode:'now',resumeJobId:'one'});
  expect(capture).not.toHaveBeenCalled();
});

function chat(events:EventRow[],paused?:string){
  const props:ChatProps={events,itemId:'sample',active:false,sending:false,paused:!!paused,pins:[],profiles:[],profile:'',
    recovery:recoveryFor(events,paused,false),onProfile:()=>{},onRemovePin:()=>{},onSend:async()=>{},onStop:()=>{},
    imageUrl:()=>'',onView:()=>{},onRevision:()=>{}};
  return renderToStaticMarkup(createElement(Chat,props));
}

it('не даёт отправить запрос повторно, если сохранённая модель не прошла проверку',()=>{
  const invalid=[...branch,{...failed(5,'one'),recoveryBlocked:true}];
  expect(recoveryFor(invalid,'one',false)).toMatchObject({phase:'blocked',origin});
  expect(()=>resumeRequest(invalid,'one',{text:'Повторить запрос'},'demo')).toThrow();
  const markup=chat(invalid,'one');
  expect(markup).toContain('>Вернуться к сохранённой</button>');
  expect(markup).not.toMatch(/>(?:Продолжить|Повторить запрос)<\/button>/u);
});

it('предлагает продолжить только подтверждённую паузу с моделью, а до первой точки позволяет явно повторить исходный запрос',()=>{
  const saved=chat(paused,'one');
  expect(saved).toContain('>Продолжить</button>');
  expect(saved).toContain('>Вернуться к сохранённой</button>');
  expect(saved).toMatch(/отмен.*очеред|очеред.*отмен/iu);
  expect(saved).not.toMatch(/Можно продолжить с последней|Вы можете продолжить с последней|Скачать B3D/iu);
  const empty=chat([input(1,'first'),start(2,'first','one'),failed(3,'one')],'one');
  expect(empty).toContain('>Повторить запрос</button>');
  expect(empty).toContain('>Начать заново</button>');
  expect(empty).not.toContain('Вернуться к сохранённой');
  const unknown=chat([...branch,row(5,{kind:'end',status:'unknown',jobId:'one'})],'one');
  expect(unknown).toContain('Исход запроса неизвестен, повторно он не отправлялся.');
  for(const previous of [unknown,chat(paused),chat([...active,row(10,{kind:'end',status:'completed',jobId:'two',revisionId:'new'})]),
    chat([...branch,row(5,{kind:'end',status:'failed',jobId:'one'})])])
    expect(previous).not.toMatch(/>(?:Продолжить|Повторить запрос)<\/button>/u);
});
