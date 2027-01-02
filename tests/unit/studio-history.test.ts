import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it,expect} from 'vitest';
import {History,branchMessages} from '../../apps/frontend/src/app/work/History.js';
import {VersionCard} from '../../apps/frontend/src/app/work/VersionCard.js';
import {conversation} from '../../apps/frontend/src/live/ChatThread.js';
import type {Revision,EventRow} from '../../apps/frontend/src/live/types.js';

const noop=()=>{};
const revisions:Revision[]=['a','b','c'].map((id,i)=>({id,parentId:i?'a':null,jobId:'job-'+id,seq:3*i+3}));
const at='2027-01-02T09:30:00Z';
const events=revisions.flatMap(({id,jobId,seq,parentId}):EventRow[]=>[
  {at,kind:'input',seq:seq-2,id,mode:'now',input:{text:'Запрос '+id}},
  {at,kind:'start',seq:seq-1,id,jobId},
  {at,kind:'end',seq,jobId,revisionId:id,parentId,status:'completed',answer:'Изменение '+id},
]);
it('показывает в ленте только родительскую цепочку, не теряет новые вопросы и сохраняет исходные номера',()=>{
  const {messages,versions}=conversation([...events,{at,kind:'end',seq:10,jobId:'ask',status:'questions',questions:[{question:'Размер?'}]}]);
  const ids=(id:string)=>branchMessages(messages,revisions,id).map(m=>m.seq);
  expect(ids('a')).toEqual([1,2,10]);
  expect(ids('b')).toEqual([1,2,4,5,10]);
  expect(ids('c')).toEqual([1,2,7,8,10]);
  expect(versions.get('c')).toBe(3);
  expect(messages).toHaveLength(7);
});
it('история оставляет все ветви по датам и отмечает текущую',()=>{
  const html=renderToStaticMarkup(createElement(History,{revisions,events,revisionId:'a',onRevision:noop,active:true,toggle:noop}));
  for(const label of ['История версий','января','Версия 1','Версия 2','Версия 3','На основе версии 1','Изменение c','aria-pressed="true"'])expect(html).toContain(label);
  expect(html.indexOf('Версия 3')).toBeLessThan(html.indexOf('Версия 2'));
});
it('карточка берёт миниатюру именно своей версии и не открывает выдачу файла',()=>{
  const html=renderToStaticMarkup(createElement(VersionCard,{itemId:'id',revisionId:'c',number:3,
    parent:1,entry:events[8],current:true,onRevision:noop}));
  for(const label of ['items/id/revisions/c/thumbnail','Версия 3','На основе версии 1','Изменение c','Открыть','января'])expect(html).toContain(label);
  expect(html).not.toMatch(/<canvas|download|\/b3d/);
});
