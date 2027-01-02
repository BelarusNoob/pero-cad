import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it,expect} from 'vitest';
import {versionDate} from '../../apps/frontend/src/app/work/SceneFrame.js';
import {SelectionCard} from '../../apps/frontend/src/app/work/SelectionCard.js';
import type {EventRow} from '../../apps/frontend/src/live/types.js';

it('берёт дату только из события сохранённой версии и не придумывает время',()=>{
  const revision={id:'r',jobId:'j',parentId:null,seq:7};
  const entry:EventRow={kind:'end',status:'completed',revisionId:'r',jobId:'j',seq:7,at:'2027-01-02T14:12:30Z'};
  expect(versionDate(revision,entry)).toMatch(/\d{1,2} января,? \d{2}:\d{2}/);
  for(const other of [{jobId:'other'},{revisionId:'other'},{seq:8},{at:'ошибка'}])
    expect(versionDate(revision,{...entry,...other})).toBeUndefined();
  expect(versionDate(revision,undefined)).toBeUndefined();
});

it('карточка детали сохраняет команды видимости, замера, пометки и ограничения движения',()=>{
  const noop=()=>{};
  const props={name:'Фасад',onClear:noop,onHide:noop,onTransparent:noop,transparent:false,children:'Замеры'};
  const card=(motion:{reason?:string;open:boolean;onClick:()=>void},pin?:()=>void)=>
    renderToStaticMarkup(createElement(SelectionCard,{...props,motion,onPin:pin}));
  const html=card({open:false,onClick:noop},noop);
  for(const label of ['Фасад','Открыть','В сообщение','Снять выбор','Скрыть деталь','Сделать прозрачной','Замеры'])
    expect(html).toContain(label);
  const blocked=card({reason:'Нет привязки',open:false,onClick:noop});
  expect(blocked).toContain('Нет привязки');
  expect(blocked).not.toMatch(/В сообщение|Открыть/);
  expect(card({open:true,onClick:noop})).toContain('Закрыть');
});
