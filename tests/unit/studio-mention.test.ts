import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it,expect} from 'vitest';
import {Mention,MentionScope,mentionIndex,resolveMention} from '../../apps/frontend/src/app/work/Mention.js';
import {ChatText} from '../../apps/frontend/src/live/ChatText.js';
import type {LiveArtifact} from '../../apps/frontend/src/live/types.js';

const part:LiveArtifact['parts'][number]={id:'p1',sourceId:'a',name:'Фасад',color:'#ccc',material:'МДФ',min:[0,0,0],max:[10,20,30]};
const shape:LiveArtifact={title:'Кухня',bounds:part,motions:[],issues:[],glb:'',b3d:'',sha256:'c'.repeat(64),
  parts:[part,{...part,id:'p2',sourceId:'b'}]};
const ref={revisionId:'r1',partId:'b'};
const noop=()=>{};

it('различает два одноимённых фасада по объекту и версии, не ищет название в ответе',()=>{
  const index=mentionIndex(shape);
  expect(resolveMention(index,'r1',ref)).toMatchObject({part:{id:'p2'},label:'Фасад №2'});
  expect(resolveMention(index,'r1',{...ref,partId:'a'})?.part.id).toBe('p1');
  expect(resolveMention(index,'r2',ref)).toBeUndefined();
  expect(resolveMention(index,'r1',{...ref,partId:'Фасад'})).toBeUndefined();
  expect(renderToStaticMarkup(h(ChatText,{text:'Фасад №2 и Фасад №1'}))).not.toContain('button');
});
it('не отправляет неоднозначную или пропавшую метку и не подменяет источник сборки',()=>{
  const ambiguous={...shape,parts:[...shape.parts,{...part,id:'p3',sourceId:'b'}]};
  const missing={...shape,parts:[part]};
  expect(resolveMention(mentionIndex(ambiguous),'r1',ref)).toBeUndefined();
  expect(resolveMention(mentionIndex(missing),'r1',ref)).toBeUndefined();
  expect(resolveMention(mentionIndex(shape,missing),'r1',ref)).toBeUndefined();
  expect(resolveMention(mentionIndex(shape,{...shape,parts:[{...part,id:'other',sourceId:'b'}]}),'r1',ref)).toBeUndefined();
});
it('кнопка доступна только с однозначной привязкой, иначе показано объяснение',()=>{
  const render=(artifact:LiveArtifact)=>renderToStaticMarkup(h(MentionScope,{revisionId:'r1',artifact,onOpen:noop,
    children:h(Mention,{target:ref,label:'Фасад'})}));
  expect(render(shape)).toContain('Фасад №2');
  const stale=render({...shape,parts:[part]});
  expect(stale).not.toContain('<button');
  expect(stale).toContain('Выберите деталь заново');
});
