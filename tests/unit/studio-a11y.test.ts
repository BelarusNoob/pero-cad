import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Tabs} from '../../apps/frontend/src/app/ui/Tabs.js';
import {Menu,MenuItem} from '../../apps/frontend/src/app/ui/Menu.js';
import {focusIndex} from '../../apps/frontend/src/app/ui/keyboard.js';

it('Tab входит только в активную вкладку, стрелки и Home/End меняют вкладки по кругу',()=>{
  const html=renderToStaticMarkup(h(Tabs,{id:'work',label:'Экран',value:'model',onChange:()=>{},
    tabs:[{id:'chat',label:'Чат'},{id:'model',label:'Модель'}]}));
  expect(html.match(/tabindex="0"/gi)).toHaveLength(1);
  expect(html).toMatch(/id="work-model-tab"[^>]+tabindex="0"/i);
  expect(focusIndex('ArrowRight',1,2,'horizontal')).toBe(0);
  expect(focusIndex('ArrowLeft',0,2,'horizontal')).toBe(1);
  expect(focusIndex('Home',1,2,'horizontal')).toBe(0);
  expect(focusIndex('End',0,2,'horizontal')).toBe(1);
  expect(focusIndex('ArrowDown',0,2,'horizontal')).toBeUndefined();
});

it('меню оставляет одну точку входа, пропускает заблокированную строку и не захватывает Tab',()=>{
  const html=renderToStaticMarkup(h(Menu,{label:'Команды',children:[
    h(MenuItem,{key:'a',selected:true,disabled:true,children:'Закрыто'}),
    h(MenuItem,{key:'b',children:'Есть доступ'}),
    h(MenuItem,{key:'c',children:'Продолжить'}),
  ]}));
  expect(html.match(/tabindex="0"/gi)).toHaveLength(1);
  expect(html).toMatch(/aria-disabled="true"[^>]*tabindex="-1"/i);
  expect(focusIndex('ArrowDown',1,2,'vertical')).toBe(0);
  expect(focusIndex('ArrowUp',0,2,'vertical')).toBe(1);
  expect(focusIndex('Tab',1,2,'vertical')).toBeUndefined();
  expect(focusIndex('Home',0,0,'vertical')).toBeUndefined();
});
