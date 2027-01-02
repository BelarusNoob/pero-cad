import {createElement as h} from 'react';
import {renderToStaticMarkup as render} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Start} from '../../apps/frontend/src/app/work/Start.js';
import {SignIn} from '../../apps/frontend/src/live/SignIn.js';
import {ActionsSummary} from '../../apps/frontend/src/app/work/ActionsSummary.js';
import {conversation} from '../../apps/frontend/src/live/ChatThread.js';
import type {EventRow} from '../../apps/frontend/src/live/types.js';

const start:EventRow={seq:1,kind:'start',at:'',jobId:'job'};
function summary(...events:Partial<EventRow>[]){
  const {messages}=conversation([start,...events.map((event,i)=>({
    ...start,kind:'progress' as const,seq:i+2,...event,
  }))]);
  const reply=messages[0];
  if(reply.kind!=='reply')throw Error('Ожидался ответ агента');
  return render(h(ActionsSummary,{reply}));
}
const call=(tool:string)=>({activity:{type:'tool_start' as const,id:tool,tool,label:'Операция'}});

it('показывает статичный контур на входе и на старте',()=>{
  for(const html of [render(h(Start,{empty:true,children:null})),render(h(SignIn,{notice:'',onSuccess:async()=>{}}))]){
    expect(html).toContain('data-mode="idle"');
    expect(html).toContain('viewBox="-20 -20 40 40"');
    expect(html).toContain('fill="none"');
  }
});

it('режим куба определяют фактические вызовы инструмента, включая вложенные',()=>{
  expect(summary()).toContain('data-mode="analyze"');
  for(const [tool,mode] of [['inspect_panels','split'],['build_model','build'],['review_geometry','check'],['unknown','analyze']]){
    expect(summary(call(tool))).toContain('data-mode="'+mode+'"');
  }
  const outer=call('finish_panels'), inner=call('inspect_drawer');
  expect(summary(outer,inner)).toContain('data-mode="split"');
  expect(summary(outer,inner,{activity:{type:'tool_end',id:'inspect_drawer',ok:true}})).toContain('data-mode="build"');
});

it('останавливает движение при остановке и снимает индикатор после конца задания',()=>{
  expect(summary(call('mount_hardware'),{kind:'stop'})).toContain('data-mode="idle"');
  expect(summary(call('measure'),{kind:'end',status:'completed'})).not.toContain('data-mode=');
});
