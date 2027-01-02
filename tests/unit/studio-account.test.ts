import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Profile} from '../../apps/frontend/src/app/pages/Profile.js';
import {readAttempts,chartDays} from '../../apps/frontend/src/app/data/expenses.js';
import {readPage,pageHash,type CabinetPage} from '../../apps/frontend/src/app/shell/route.js';
const noop=()=>{};
const render=(section:CabinetPage,admin:boolean)=>renderToStaticMarkup(h(Profile,{
  section,admin,dark:false,name:'Сотрудник',profiles:[{id:'p',title:'Тестовая модель',reasoning:'high'}],
  onClose:noop,onChange:noop,onTheme:noop,onOpen:noop,
}));
it('сотруднику доступны только профиль и личный отчёт, прямой адрес не открывает административные данные',()=>{
  const html=render('profile',false);
  expect(html).toContain('Тестовая модель');
  expect(html).toContain('Мои расходы');
  expect(html).not.toMatch(/Расходы команды|Сотрудники|Модели ИИ|Библиотека знаний/);
  expect(render('my-expenses',false)).toContain('Личный отчёт пока недоступен');
  for(const section of ['users','models','knowledge','expenses'] as const){
    const denied=render(section,false);
    expect(denied).toContain('Доступно администратору');
    expect(denied).not.toMatch(/xp-filters|CSV|Тестовая модель/);
    const page={viewer:true,panel:section};
    expect(readPage(pageHash(page))).toEqual(page);
  }
});
it('администратор видит текущие профили, недоступные действия и доступ к настоящим расходам',()=>{
  expect(render('profile',true)).toContain('Расходы команды');
  expect(render('users',true)).toContain('Управление сотрудниками пока недоступно');
  expect(render('models',true)).toContain('Тестовая модель');
  expect(render('knowledge',true)).toContain('Библиотека пока недоступна');
  expect(render('expenses',true)).toContain('Считаем расходы');
});
it('график сохраняет неизвестную стоимость отдельно от нулевой и не смешивает валюты',()=>{
  const header='Начало;Пользователь;Изделие;Редакция;Запрошенная модель;Исполнитель;Статус;Входные токены;Выходные токены;Денежный эквивалент;Валюта;Стоимость известна';
  const base='2027-01-02T10:00:00Z;"Иван; мастер";i;r;M;designer;done;2;3;';
  const records=readAttempts([header,base+'0;USD;да',base+';USD;нет',base+'1,25;USD;да'].join('\r\n'));
  expect(records[0].user).toBe('Иван; мастер');
  expect(records.map(r=>r.amount)).toEqual([0,null,1.25]);
  expect(chartDays(records)[0]).toMatchObject({total:1.25,missing:1});
  expect(chartDays([records[1]])[0].total).toBeNull();
  expect(chartDays([...records,{...records[2],currency:'EUR'}])).toEqual([]);
  expect(()=>readAttempts('Другая выгрузка')).toThrow();
});
