import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {initialSelection} from '../../apps/frontend/src/live/Studio.js';
import {SignIn} from '../../apps/frontend/src/live/SignIn.js';


const item='40000000-0000-4000-8000-000000000001';
const revision='40000000-0000-4000-8000-000000000002';
const assembly='40000000-0000-4000-8000-000000000003';

it('не выбирает сохранённое изделие, если адрес не содержит его корректного идентификатора',()=>{
  for(const query of ['','?item=wrong','?revision='+revision,'?assembly='+assembly,'?item=&revision='+revision])
    expect(initialSelection(query)).toBeUndefined();
});

it('сохраняет точную ссылку на изделие, редакцию и сборку при входе',()=>{
  expect(initialSelection('?item='+item+'&revision='+revision+'&assembly='+assembly))
    .toMatchObject({id:item,fresh:false,startRevision:revision,startJob:assembly});
  for(const suffix of ['','&revision=error','&assembly='+assembly]){
    const target=initialSelection('?item='+item+suffix);
    expect(target?.id).toBe(item);
    expect(target?.startRevision).toBeUndefined();
    expect(target?.startJob).toBeUndefined();
  }
});

it('оставляет вход по приглашению без ссылки в прежний CAD',()=>{
  const form=renderToStaticMarkup(createElement(SignIn,{notice:'',onSuccess:async()=>{}}));
  expect(form).not.toMatch(/К основному интерфейсу|studio-back/);
  expect(form).toContain('Вход в PERO CAD');
  expect(form).toMatch(/type="email"[^>]*disabled/);
  expect(form).toContain('Электронная почта');
  expect(form).toContain('Пароль');
  expect(form).toContain('Вход по почте пока недоступен');
  expect(form).toContain('Код приглашения');
  expect(form).toContain('Войти');
});
