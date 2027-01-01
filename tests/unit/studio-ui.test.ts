import {createElement, type ComponentType, type ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Avatar} from '../../apps/frontend/src/app/ui/Avatar.js';
import {Button,IconButton} from '../../apps/frontend/src/app/ui/Button.js';
import {SearchField,SelectField,TextField} from '../../apps/frontend/src/app/ui/Field.js';
import {Kbd} from '../../apps/frontend/src/app/ui/Kbd.js';
import {ListRow} from '../../apps/frontend/src/app/ui/List.js';
import {Menu,MenuItem} from '../../apps/frontend/src/app/ui/Menu.js';
import {Page,SectionTitle} from '../../apps/frontend/src/app/ui/Page.js';
import {Modal,Panel,Popover} from '../../apps/frontend/src/app/ui/Surface.js';
import {Notice,Status} from '../../apps/frontend/src/app/ui/Status.js';
import {Swatch,Thumb} from '../../apps/frontend/src/app/ui/Swatch.js';
import {Tabs} from '../../apps/frontend/src/app/ui/Tabs.js';
import {Expenses} from '../../apps/frontend/src/live/Expenses.js';
import {ItemsList,visibleItems} from '../../apps/frontend/src/live/ItemsList.js';
import type {ItemSummary} from '../../apps/frontend/src/live/types.js';

const h=createElement;
const html=<P,>(type:ComponentType<P>,props:P,...children:ReactNode[])=>renderToStaticMarkup(h(type,props,...children));
const text=(mark:string)=>mark.replace(/<[^>]+>/g,'');
const Icon=()=>h('svg',{viewBox:'0 0 10 10'});
const item=(id:string,patch:Partial<ItemSummary>={}):ItemSummary=>({id,title:'Тумба '+id,updatedAt:'2026-12-29T11:35:10.000Z',
  revisionId:'rev-'+id,access:'owner',...patch});
const labels=(mark:string)=>[...mark.matchAll(/<label class="ui-field__label" for="([^"]+)">/gu)].map(([,id])=>id);

it('список изделий собран из элементов набора: закрытие, поиск, строки с действием справа, создание',()=>{
  const items=[item('a'),item('b',{access:'viewer'}),item('c',{access:'owner',title:'Полка'})];
  expect(visibleItems(items,'')).toEqual(items);
  expect(visibleItems(items,' тум ')).toEqual([items[0],items[1]]);
  expect(visibleItems(items,'полка')).toEqual([items[2]]);
  const list=html(ItemsList,{dialogRef:{current:null},items,filter:'',onFilter:()=>{},currentId:'a',onChoose:()=>{},
    onClose:()=>{},onCreate:()=>{},onShare:()=>{}});
  expect(list).toContain('<dialog class="live-list" aria-labelledby="live-list-heading"');
  expect(list).toContain('<h2 id="live-list-heading">Изделия</h2>');
  expect(list.match(/class="ui-iconbtn"/gu)).toHaveLength(1);
  expect(list).toContain('aria-label="Закрыть список"');
  expect(list).toContain('type="search"');
  expect(list).toContain('aria-label="Поиск по изделиям"');
  expect(list).toContain('placeholder="Поиск по изделиям"');
  expect(list.match(/class="ui-row[^"]* live-item/gu)).toHaveLength(3);
  expect(list.match(/aria-current="true"/gu)).toHaveLength(1);
  expect(list).toContain('Тумба a');
  expect(list).toContain('Только просмотр');
  // «Доступ» — только у владельца и администратора; действие справа не вложено в основную кнопку строки.
  expect(list.match(/aria-label="Доступ к изделию «/gu)).toHaveLength(2);
  expect(list).not.toContain('aria-label="Доступ к изделию «Тумба b»"');
  expect(list.match(/class="ui-btn ui-btn_ghost ui-btn_sm"/gu)).toHaveLength(2);
  expect(list).toContain('class="ui-btn ui-btn_ghost live-create"');
  // Щелчок по кнопкам набора не передаёт событие в действия списка и создания.
  expect(list).toContain('Новое изделие');
  expect(list).toContain('/items/a/revisions/rev-a/thumbnail');
  const bare=html(ItemsList,{dialogRef:{current:null},items,filter:'полка',onFilter:()=>{},onChoose:()=>{},onClose:()=>{}});
  expect(bare).not.toContain('Новое изделие');
  expect(bare).not.toContain('Доступ');
  expect(text(bare)).toContain('Полка');
  const empty=html(ItemsList,{dialogRef:{current:null},items,filter:'нет такого',onFilter:()=>{},onChoose:()=>{},onClose:()=>{}});
  expect(empty).toContain('Ничего не найдено');
  expect(html(ItemsList,{dialogRef:{current:null},items:[],filter:'',onFilter:()=>{},onChoose:()=>{},onClose:()=>{}}))
    .toContain('Здесь появятся созданные изделия.');
});

it('расходы на элементах набора: инструменты с подписями, подписи полей связаны с полями, сброс и статус',()=>{
  const xp=html(Expenses,{onClose:()=>{},onOpen:()=>{}});
  expect(xp).toContain('aria-labelledby="xp-title"');
  expect(xp.match(/class="ui-iconbtn"/gu)).toHaveLength(2);
  expect(xp).toContain('aria-label="Обновить отчёт"');
  expect(xp).toContain('aria-label="Закрыть расходы"');
  const ids=labels(xp);
  expect(ids).toHaveLength(5);
  for(const id of ids)expect(xp).toContain('id="'+id+'"');
  for(const label of ['Начало периода','Конец периода','Сотрудник','Модель','Изделие'])expect(xp).toContain('>'+label+'</label>');
  expect(xp).toContain('type="date"');
  expect(xp).toContain('class="ui-field__control"');
  expect(xp).toContain('class="ui-btn ui-btn_ghost ui-btn_sm"');
  expect(xp).toContain('Сбросить');
  expect(xp).toContain('role="status"');
  expect(xp).toContain('Считаем расходы');
});

it('кнопки: основная, вторичная, инструмент с подписью для средств доступности',()=>{
  expect(html(Button,{variant:'primary',icon:h(Icon)},'Отправить'))
    .toMatch(/<button[^>]*type="button"[^>]*class="ui-btn ui-btn_primary"[^>]*>/u);
  const icon=html(IconButton,{label:'Тёмная тема',pressed:false,expanded:true,ariaControls:'menu',icon:h(Icon)});
  expect(icon).toContain('aria-label="Тёмная тема"');
  expect(icon).toContain('title="Тёмная тема"');
  expect(icon).toContain('aria-pressed="false"');
  expect(icon).toContain('aria-expanded="true"');
  expect(icon).toContain('aria-controls="menu"');
  expect(text(icon)).toBe('');
  expect(html(IconButton,{label:'Закрыть',icon:h(Icon)})).not.toContain('aria-pressed');
});

it('поля: подпись, подсказка и ошибка связаны с полем через aria',()=>{
  const field=html(TextField,{id:'email',label:'Электронная почта',hint:'Как в приглашении',error:'Неверный адрес'});
  expect(field).toContain('for="email"');
  expect(field).toContain('aria-describedby="email-hint email-error"');
  expect(field).toContain('role="alert"');
  expect(field).toContain('aria-invalid="true"');
  const search=html(SearchField,{value:'',onChange:()=>{},label:'Поиск',placeholder:'Имя или почта'});
  expect(search).toContain('type="search"');
  expect(search).toContain('aria-label="Поиск"');
  expect(search).toContain('placeholder="Имя или почта"');
  expect(html(SearchField,{value:'шку',onChange:()=>{},label:'Поиск'})).toContain('aria-label="Очистить"');
  const select=html(SelectField,{label:'Период',value:'7',onChange:()=>{}},h('option',{value:'7'},'7 дней'));
  expect(select).toContain('<select');
  expect(select).toContain('7 дней');
});

it('окно: заголовок связан с диалогом, внутри прокрутка, закрытие названо; панель и всплывающая область',()=>{
  const modal=html(Modal,{title:'История версий',onClose:()=>{}},h('p',null,'Содержимое'));
  expect(modal).toMatch(/<dialog[^>]*aria-labelledby="([^"]+)"[^>]*>[\s\S]*?<h2[^>]*id="\1"/u);
  expect(modal).toContain('История версий');
  expect(modal).toContain('class="ui-modal__body"');
  expect(modal).toContain('aria-label="Закрыть"');
  expect(html(Panel,null,'Всплывающая панель')).toContain('class="ui-panel"');
  const pop=html(Popover,{label:'Инструменты',onClose:()=>{}},h('button',{type:'button'},'Рентген'));
  expect(pop).toContain('class="ui-popover"');
  expect(pop).toContain('role="dialog"');
  expect(pop).toContain('aria-label="Инструменты"');
});

it('меню: role menu, пункты с состоянием выбора, отключением и цифровой подсказкой',()=>{
  const menu=html(Menu,{label:'Действия'},
    h(MenuItem,{selected:true,kbd:'1'},'Шалфей'),
    h(MenuItem,{disabled:true},'Графит'));
  expect(menu).toContain('role="menu"');
  expect(menu).toContain('aria-label="Действия"');
  expect(menu.match(/role="menuitemradio"/g)).toHaveLength(2);
  expect(menu).toContain('aria-checked="true"');
  expect(menu).toContain('aria-checked="false"');
  expect(menu).toContain('aria-disabled="true"');
  expect(menu).toContain('Шалфей');
  expect(text(html(Kbd,null,'1'))).toBe('1');
});

it('вкладки: одна выбранная, каждая связана со своей панелью',()=>{
  const tabs=html(Tabs,{id:'mobile',label:'Экран',value:'chat',onChange:()=>{},
    tabs:[{id:'chat',label:'Чат'},{id:'model',label:'Модель'}]});
  expect(tabs).toContain('role="tablist"');
  expect(tabs.match(/role="tab"/g)).toHaveLength(2);
  expect(tabs.match(/aria-selected="true"/g)).toHaveLength(1);
  expect(tabs).toContain('aria-controls="mobile-chat"');
  expect(tabs).toContain('aria-controls="mobile-model"');
  expect(text(tabs)).toBe('ЧатМодель');
});

it('статус читается текстом и значком без цвета; состояние недоступности называет причину и действие',()=>{
  for(const tone of ['waiting','progress','good','bad','neutral'] as const){
    const status=html(Status,{tone},h('span',null,'Идёт сборка'));
    expect(status).toContain('role="status"');
    expect(status).toContain('class="ui-status ui-status_'+tone+'"');
    expect(status).toContain('<svg');
    expect(text(status)).toBe('Идёт сборка');
  }
  const notice=html(Notice,{title:'Проекты пока недоступны',reason:'Сервер не хранит принадлежность изделия проекту',
    action:h('button',{type:'button'},'Подробнее')});
  expect(notice).toContain('Проекты пока недоступны');
  expect(notice).toContain('Сервер не хранит принадлежность изделия проекту');
  expect(notice).toContain('Подробнее');
  expect(notice).toContain('role="note"');
});

it('образцы, аватар, строка списка, страница и заголовок раздела',()=>{
  expect(html(Swatch,{color:'#40705a',label:'Шалфей'})).toContain('style="background:#40705a"');
  expect(html(Thumb,{src:'x.png',alt:'Фасад матовый'})).toContain('alt="Фасад матовый"');
  const avatar=html(Avatar,{name:'Сотрудник 01'});
  expect(avatar).toContain('aria-hidden="true"');
  expect(text(avatar)).toBe('С');
  const row=html(ListRow,{icon:h(Icon),title:'Тумба под стол',caption:'29 декабря, 14:32',selected:true,
    trailing:h('button',{type:'button'},'Открыть')});
  expect(row).toContain('aria-current="true"');
  expect(row).toContain('Тумба под стол');
  expect(row).toContain('29 декабря, 14:32');
  // Действие справа не вложено в основную кнопку строки: она закрывается раньше.
  const first=row.indexOf('<button');
  const second=row.indexOf('<button',first+1);
  expect(second).toBeGreaterThan(row.indexOf('</button>',first));
  const page=html(Page,{title:'Мои расходы',back:{href:'#/new',label:'К диалогу'},meta:'Демонстрация'},h(SectionTitle,null,'Операции'));
  expect(page).toContain('href="#/new"');
  expect(page).toContain('К диалогу');
  expect(page).toContain('Демонстрация');
  expect(page).toContain('class="ui-section-title"');
});
