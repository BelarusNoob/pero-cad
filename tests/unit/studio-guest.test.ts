import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {studioEntry} from '../../apps/frontend/src/app/data/shares.js';
import {Guest} from '../../apps/frontend/src/app/pages/Guest.js';

const item='?item=40000000-0000-4000-8000-000000000001&revision=40000000-0000-4000-8000-000000000002';
it('не открывает личную сессию из гостевого фрагмента, даже с указанием изделия',()=>{
  for(const hash of ['#guest','#guest/secret','#share=secret','#/guest?token=secret','#guest=','#viewer&gu%65st=secret','#token=secret'])
    expect(studioEntry(item,hash)).toEqual({kind:'guest'});
  expect(studioEntry(item+'&share=secret','#profile')).toEqual({kind:'guest'});
});
it('разрешает обычные адреса студии, просмотра, списка и кабинета',()=>{
  for(const hash of ['','#viewer','#items','#profile','#my-expenses','#expenses','#models','#users','#knowledge','#viewer/profile'])
    expect(studioEntry(item+'&assembly=40000000-0000-4000-8000-000000000003',hash)).toEqual({kind:'studio'});
});
it('передаёт только прежний клиентский фрагмент на прежнюю страницу',()=>{
  for(const key of ['review','approval3d','confirm-email']){
    const hash='#'+key+'=a%2Fb%2B%26';
    expect(studioEntry(item,hash+'&other=secret')).toEqual({kind:'legacy',href:'/api/web/client'+hash});
  }
});
it('при отсутствии серверного доступа скрывает данные и не предлагает вход или отправку',()=>{
  const html=renderToStaticMarkup(createElement(Guest));
  expect(html).toContain('Ссылка недоступна');
  expect(html).toContain('комментарии');
  expect(html).not.toMatch(/<form|<input|<a |<canvas|<nav|studio-api|Войти|Расходы|Отправить|Проверено/);
});
