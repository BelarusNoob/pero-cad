import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Chat} from '../../apps/frontend/src/live/Chat.js';
import type {ChatProps,EventRow} from '../../apps/frontend/src/live/types.js';
import {conversation} from '../../apps/frontend/src/live/ChatThread.js';
import {sameEntry,sameMessage} from '../../apps/frontend/src/app/work/Message.js';
import {readingAbove,sameThread} from '../../apps/frontend/src/app/work/Thread.js';

const noop=()=>{};
const row=(seq:number,event:Partial<EventRow>):EventRow=>({seq,at:'',kind:'progress',jobId:'job',...event});
const events=[row(1,{kind:'input',id:'m',input:{text:'Стол'}}),row(2,{kind:'start',id:'m'}),
  row(3,{activity:{type:'tool_start',id:'a',label:'Сверяю размеры'}}),
  row(4,{activity:{type:'tool_end',id:'a',ok:true,durationMs:1200}})];
const chat:ChatProps={itemId:'id',events,profiles:[],profile:'one',active:true,sending:false,pins:[],onSend:async()=>{},
  onStop:noop,onRemovePin:noop,imageUrl:()=>'',onRevision:noop,onView:noop};

it('показывает действия компактно, сохраняет старое обещание как текст и поясняет текущие условия выдачи',()=>{
  const answer='Файл B3D доступен для скачивания.';
  const html=renderToStaticMarkup(createElement(Chat,{...chat,active:false,
    events:[...events,row(5,{kind:'end',status:'completed',answer})]}));
  expect(html).toMatch(/<summary[^>]*>.*Сверяю размеры.*<\/summary>/);
  expect(html).toContain(answer);
  expect(html).toContain('Доступность файла определяется текущим статусом');
  expect(html).not.toMatch(/download=|href=|lc-signature/);
});
it('при добавлении порции журнала сохраняет старые строки, но обновляет очередь и незавершённый ответ',()=>{
  const [user,reply]=conversation(events).messages;
  const [same,changed]=conversation([...events,row(5,{activity:{type:'text',delta:'Проверяю'}})]).messages;
  expect(sameEntry(user,same)).toBe(true);
  if(user.kind==='user')expect(sameEntry(user,{...user,queued:true})).toBe(false);
  expect(sameEntry(reply,conversation(events).messages[1])).toBe(true);
  expect(sameEntry(reply,changed)).toBe(false);
  expect(sameEntry(reply,conversation([...events,row(5,{kind:'stop'})]).messages[1])).toBe(false);
});
it('не уводит от чтения истории, у нижней границы следует за ответом',()=>{
  expect(readingAbove({scrollHeight:1200,clientHeight:500,scrollTop:300})).toBe(true);
  expect(readingAbove({scrollHeight:1200,clientHeight:500,scrollTop:698})).toBe(false);
});
it('черновик и состояние отправки не обновляют старые строки, а новый ответ появляется в ленте',()=>{
  const thread=conversation(events);
  const props={thread,chat,view:noop,change:noop,answers:{},toLatest:null};
  const next={...props,chat:{...chat,sending:true,pins:[{revisionId:'r',partId:'p',name:'Дно'}]}};
  expect(sameThread(props,next)).toBe(true);
  expect(sameThread(props,{...props,thread:conversation([...events,row(5,{kind:'end'})])})).toBe(false);
  const first={...props,m:thread.messages[0],versions:thread.versions,multiple:false,interactive:false};
  expect(sameMessage(first,{...first,chat:next.chat})).toBe(true);
  expect(sameMessage(first,{...first,chat:{...chat,itemId:'other'}})).toBe(false);
});
