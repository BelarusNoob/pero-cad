import { expect, it, vi } from 'vitest';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import type { Context, AssistantMessage, Model, Api } from '@earendil-works/pi-ai';
import { DesignSession } from '../../studio/agent/session.js';
import { JournalConflict, type Entry, type SessionKey } from '../../studio/agent/journal.js';
import type { Workspace } from '../../studio/agent/workspace.js';
import type { SessionArchive } from '../../studio/agent/archive.js';

const model:Model<Api> = {id:'test',provider:'private',api:'openai-responses',baseUrl:'https://example.test',
  name:'Test',reasoning:true,contextWindow:10000,maxTokens:4000,input:['text','image'],
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const scope={workspaceId:'a',itemId:'lamp'};
const command=(id:string,text:string,mode:'now'|'queue'='now')=>({id,input:{text},userId:'owner',profile:'writer',mode});
const question={name:'ask_user',arguments:{questions:[{question:'Высота?',options:['720','750']}]}};
const create={name:'build_model',arguments:{source:'пример'}};
type Action = string | typeof question | typeof create;

function setup(actions:Action[]){
  const entries:Entry[]=[];
  const data = new Map<string,Parameters<SessionArchive['save']>[1]>();
  const contexts:Context[]=[];
  const journal={
    read:async(key:SessionKey,after=0)=>key.workspaceId===scope.workspaceId && key.itemId===scope.itemId
      ? structuredClone(entries.slice(after)) : [],
    append:async(_:SessionKey,seq:number,key:string,event:Record<string,unknown>)=>{
      if(seq!==entries.length || entries.some(e=>e.key===key)) throw new JournalConflict();
      const entry={seq:seq+1,key,event:structuredClone(event),at:new Date().toISOString()};
      entries.push(entry);
      return entry;
    }
  };
  const archive={
    save:async(_:SessionKey,value:Parameters<SessionArchive['save']>[1])=>{
      const id='ref-'+data.size;
      data.set(id,structuredClone(value));
      return id;
    },
    load:async(key:SessionKey,id:string)=>{
      if(key.workspaceId!==scope.workspaceId || key.itemId!==scope.itemId) throw new Error('Вложение недоступно.');
      return structuredClone(data.get(id)!);
    },
  };
  let beforeReply:()=>Promise<void> = async()=>{};
  const streamFn=(_model:Model<Api>,context:Context)=>{
    const stream=new AssistantMessageEventStream();
    contexts.push(structuredClone(context));
    const action=actions.shift()??'Готово';
    void beforeReply().then(()=>{
      const reason=typeof action==='string'?'stop':'toolUse';
      const msg:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:1,
        stopReason:reason,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:{...model.cost,total:0}},
        content:typeof action==='string'?[{type:'text',text:action}]:[{type:'toolCall',id:'call_'+contexts.length,...action}]};
      stream.push({type:'start',partial:msg});
      stream.push({type:'done',reason,message:msg});
      stream.end();
    });
    return stream;
  };
  const build=vi.fn(async()=>{throw new Error('Не выполнять устаревшее построение');});
  const provider=vi.fn(()=>({model,streamFn}));
  const session=(key:SessionKey=scope)=>new DesignSession(key,{archive,journal,provider,
    workspace:()=>({build,inspect:()=>({})} as unknown as Workspace)});
  return {session,entries,data,contexts,build,provider,intercept(fn:()=>Promise<void>){beforeReply=fn;}};
}

it('перезагрузка после вопроса сохраняет варианты и историю, дубликат не вызывает модель повторно',async()=>{
  const {session,contexts}=setup([question,'Выбрана высота 750 мм']);
  const first=session();
  const cmd=command('1','Собери стол');
  await Promise.all([first.send(cmd),session().send(cmd)]);
  await Promise.all([first.work(),session().work()]);
  const events=await first.events();
  expect(contexts).toHaveLength(1);
  expect(JSON.stringify(events)).toContain('Высота?');
  expect(JSON.stringify(events)).not.toContain('ref-');
  expect(await session().events(events.at(-1)!.seq)).toEqual([]);
  await session().send(cmd);
  await session().work();
  expect(contexts).toHaveLength(1);
  await expect(first.send(command('1','Другой запрос'))).rejects.toThrow();
  await session().send(command('2','750 мм'));
  await session().work();
  expect(JSON.stringify(contexts[1].messages)).toContain('Собери стол');
  expect(JSON.stringify(contexts[1].messages)).toContain('Высота?');
  expect(JSON.stringify(contexts[1].messages)).toContain('750 мм');
  expect(JSON.stringify(await first.events(events.at(-1)!.seq))).toContain('Выбрана высота 750 мм');
});

it('принимает уточнение до запуска устаревшего инструмента и отдельно выполняет очередь',async()=>{
  const {session,contexts,build,intercept,provider}=setup([create,'Верх белый','Поменял ножки']);
  const owner=session();
  await owner.send(command('1','Сделай стол'));
  intercept(async()=>{
    if(contexts.length!==1)return;
    await session().send(command('2','Сделай ещё верх белым'));
    await session().send(command('3','Поменяй ножки','queue'));
  });
  await owner.work();
  expect(build).not.toHaveBeenCalled();
  expect(JSON.stringify(contexts[1])).toContain('Сделай ещё верх белым');
  expect(JSON.stringify(contexts[1])).not.toContain('Поменяй ножки');
  expect(JSON.stringify(contexts[2])).toContain('Поменяй ножки');
  expect(provider).toHaveBeenCalledTimes(2);
});

it('отмена с другой вкладки исключает поздний ответ и повторный запуск',async()=>{
  const {session,contexts,intercept,entries}=setup(['уже не нужно']);
  const owner=session();
  await owner.send(command('1','Сделай модель'));
  intercept(async()=>{await session().stop();});
  await owner.work();
  await session().work();
  expect(contexts).toHaveLength(1);
  expect(JSON.stringify(entries)).not.toContain('уже не нужно');
  expect(JSON.stringify(await owner.events())).toContain('cancelled');
});

it('после потери процесса не начинает неизвестный платный ход заново',async()=>{
  const {session,contexts,entries}=setup(['Ответ получен']);
  const owner=session();
  await owner.send(command('1','Сделай модель'));
  await owner.work();
  const index=entries.findIndex(e=>e.event.kind==='start');
  expect(index).toBeGreaterThanOrEqual(0);
  entries.splice(index+1);
  await session().work();
  expect(contexts).toHaveLength(1);
  await session().interruptLostWorker(String(entries[index].event.jobId));
  await session().work();
  expect(contexts).toHaveLength(1);
  expect(JSON.stringify(await owner.events())).toContain('unknown');
});

it('после потери процесса передаёт исходное задание и уточнение только при явном продолжении',async()=>{
  const {session,contexts,entries,intercept}=setup(['Ответ потерян','Продолжил работу']);
  const initial=command('1','Собери тумбу с двумя ящиками');
  const extra=command('2','Ширину измени на 470 мм');
  const resume=command('3','Продолжай');
  await session().send(initial);
  intercept(async()=>{
    if(contexts.length!==1)return;
    const run=entries.find(e=>e.event.kind==='start')!;
    await session().send(extra);
    await session().interruptLostWorker(String(run.event.jobId));
  });
  await session().work();
  await session().work();
  expect(contexts).toHaveLength(1);
  expect(JSON.stringify(await session().events())).toContain('unknown');
  await session().send(resume);
  await session().work();
  expect(contexts).toHaveLength(2);
  const resumed=contexts[1].messages;
  expect(resumed.filter(m=>m.role==='user').map(m=>m.content))
    .toEqual([initial.input.text,extra.input.text,resume.input.text]);
  expect(JSON.stringify(resumed)).not.toContain('Ответ потерян');
});

it('восстанавливает из событий пометки, ответы и порядок фото, отдаёт файлы отдельно только в области изделия',async()=>{
  const {session}=setup(['Уточнения получены']);
  const images=[
    {type:'image' as const,mimeType:'image/png',data:'AAEC'},
    {type:'image' as const,mimeType:'image/jpeg',data:'AQID'},
  ];
  const text='Оставь правую боковину';
  const notes=[{revisionId:'r-7',partId:'left',text:'Здесь шпон'}];
  const answers=[{question:'Размер?',answer:'780 мм'}];
  await session().send({...command('photo',text),input:{text,images,notes,answers}});
  await session().work();
  const afterReload=session();
  const events=await afterReload.events();
  expect(events).toContainEqual(expect.objectContaining({kind:'input',id:'photo',input:{
    text,notes,answers,images:[{index:0,mimeType:'image/png'},{index:1,mimeType:'image/jpeg'}],
  }}));
  expect(JSON.stringify(events)).not.toMatch(/AAEC|AQID|ref-|"data":|"ref":|"digest":/);
  expect(await afterReload.image('photo',1)).toEqual(images[1]);
  expect(await afterReload.image('photo',0)).toEqual(images[0]);
  await expect(afterReload.image('photo',2)).rejects.toThrow();
  await expect(session({...scope,workspaceId:'b'}).image('photo',0)).rejects.toThrow();
  await expect(session({...scope,itemId:'other'}).image('photo',0)).rejects.toThrow();
});
