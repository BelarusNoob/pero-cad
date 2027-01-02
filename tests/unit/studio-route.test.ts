import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {pageHash,readPage,availableItems} from '../../apps/frontend/src/app/shell/route.js';
import {Shell} from '../../apps/frontend/src/app/shell/Shell.js';
import type {ItemSummary} from '../../apps/frontend/src/live/types.js';

const items:ItemSummary[]=(['owner','viewer','editor'] as const).map(access=>({id:access,title:'Стол '+access,updatedAt:'',access}));
const noop=()=>{};

it('переходит между просмотром, списком и расходами, игнорирует неизвестный раздел',()=>{
  expect(readPage('')).toEqual({viewer:false});
  expect(readPage('#unknown')).toEqual({viewer:false});
  expect(readPage('#vieweritems')).toEqual({viewer:false});
  for(const viewer of [true,false])for(const panel of ['items','expenses',undefined] as const)
    expect(readPage(pageHash({viewer,panel}))).toEqual({viewer,panel});
});
it('оставляет в истории сотрудника только свои изделия',()=>{
  expect(availableItems(items,false)).toEqual([items[0]]);
  expect(availableItems(items,true)).toEqual(items);
});
it('открывает рабочую область с историей, поиском и темой без общей панели',()=>{
  const html=renderToStaticMarkup(createElement(Shell,{items:availableItems(items,false),fresh:true,viewer:false,dark:false,
    onCreate:noop,onView:noop,onItems:noop,onChoose:noop,onTheme:noop,onRefresh:noop,children:'Диалог'}));
  for(const text of ['Диалог','Стол owner','Новое изделие','Просмотр','Поиск','Проекты','Тёмная тема'])expect(html).toContain(text);
  expect(html).not.toMatch(/Стол viewer|Стол editor|Главная|Расходы на ИИ|class="top"/);
});
