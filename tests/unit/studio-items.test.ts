import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Items,visibleItems} from '../../apps/frontend/src/app/pages/Items.js';
import type {ItemSummary} from '../../apps/frontend/src/live/types.js';

const row=(id:string,title:string,access:ItemSummary['access']='owner'):ItemSummary=>({
  id,title,access,updatedAt:'2026-12-29T11:35:10.000Z',revisionId:'rev-'+id,
});
const items=[row('a','Тумба'),row('b','Полка'),row('c','Доступное админу','admin'),
  row('d','Чужая тумба','editor'),row('e','Для коллеги','viewer')];
const noop=()=>{};
const props={items,filter:'',onFilter:noop,currentId:'a',onChoose:noop,onClose:noop,onCreate:noop};
it('показывает в истории и поиске только свои изделия, даже при старых правах сотрудника',()=>{
  const html=renderToStaticMarkup(h(Items,props));
  for(const label of ['Мои изделия','Поиск по изделиям','Тумба','Полка','Закрыть список','История версий','Новое изделие','Проекты'])
    expect(html).toContain(label);
  expect(html).toContain('items/a/revisions/rev-a/thumbnail');
  expect(html.match(/aria-current="true"/g)).toHaveLength(1);
  expect(html).not.toMatch(/Доступ к изделию|Чужая тумба|Доступное админу|Для коллеги|\/access/);
  expect(renderToStaticMarkup(h(Items,{...props,filter:'чужая'}))).toContain('Ничего не найдено');
});
it('поддерживает поиск без учёта регистра, фильтр и пустую историю',()=>{
  expect(visibleItems(items,'')).toEqual(items);
  expect(visibleItems(items,' тум ')).toEqual([items[0],items[3]]);
  expect(visibleItems(items,'полКА')).toEqual([items[1]]);
  const html=renderToStaticMarkup(h(Items,{...props,filter:'полка'}));
  expect(html).toContain('Полка');
  expect(html).not.toContain('Тумба');
  expect(renderToStaticMarkup(h(Items,{...props,items:[]}))).toContain('Здесь появятся созданные изделия.');
});
it('администратор видит доступные изделия без возможности выдавать коллегам права',()=>{
  const html=renderToStaticMarkup(h(Items,{...props,admin:true}));
  expect(html).toContain('Доступное админу');
  expect(html).not.toMatch(/Доступ к изделию|\/access/);
});
