import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it,expect,vi} from 'vitest';
import {Chat} from '../../apps/frontend/src/live/Chat.js';
import {createWork} from '../../apps/frontend/src/app/data/work.js';
import type {ChatProps} from '../../apps/frontend/src/live/types.js';

const noop=()=>{};
const chat:ChatProps={itemId:'id',profiles:[{id:'one',title:'Название с сервера'},{id:'two',title:'Другой профиль'}],
  profile:'one',active:false,sending:false,pins:[],events:[],onSend:async()=>{},onProfile:noop,onStop:noop,
  onRemovePin:noop,imageUrl:()=>'',onRevision:noop,onView:noop};

it('показывает один ввод и доступную модель без списка для переключения и вымышленных проектов',()=>{
  const html=renderToStaticMarkup(createElement(Chat,chat));
  expect(html).toContain('Что спроектируем?');
  expect(html).toContain('Опишите мебель или прикрепите изображение');
  expect(html).toContain('Прикрепить фото');
  expect(html).toContain('Название с сервера');
  expect(html).toContain('Проекты пока недоступны');
  expect(html).not.toMatch(/<select|Другой профиль|<canvas|Здесь появится/);
  expect(html.match(/<textarea/g)).toHaveLength(1);
});

it('после отправки сохраняет ввод и показывает переписку вместо старта',()=>{
  const html=renderToStaticMarkup(createElement(Chat,{...chat,events:[
    {seq:1,kind:'input',id:'m1',at:'',mode:'now',input:{text:'Полка для книг'}},
  ]}));
  expect(html).toContain('Полка для книг');
  expect(html).toContain('Сообщение агенту');
  expect(html).toContain('Название с сервера');
  expect(html).not.toMatch(/Что спроектируем|Выбрать проект|<select/);
});

it('до отправки не запрашивает изделие, первое сообщение допускает одно фото без текста',async()=>{
  const fetch=vi.fn(async()=>Response.json({events:[],active:false,revisions:[]}));
  vi.stubGlobal('fetch',fetch);
  const work=createWork({id:'id',fresh:true,narrow:()=>false,viewer:()=>false,capture:()=>undefined,
    profile:()=>'one',historyState:()=>null,onReadOnly:noop,onSessionLost:noop,onAccessLost:noop});
  try{
    work.start();
    expect(fetch).not.toHaveBeenCalled();
    const images=[{type:'image' as const,mimeType:'image/png',data:'AA=='}];
    await work.send({images},'now');
    expect(fetch).toHaveBeenNthCalledWith(1,'studio-api/items/id/messages',
      expect.objectContaining({method:'POST',body:expect.stringContaining(JSON.stringify({images}))}));
  }finally{work.dispose();vi.unstubAllGlobals();}
});
