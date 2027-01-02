import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it,expect} from 'vitest';
import {Composer,composeInput,sameComposer,type ComposerProps} from '../../apps/frontend/src/app/work/Composer.js';
import type {Pin} from '../../apps/frontend/src/live/types.js';

const noop=()=>{};
const pins:Pin[]=[{revisionId:'a',partId:'left',name:'Фасад №1'},{revisionId:'a',partId:'right',name:'Фасад №2'}];
const photo={type:'image' as const,mimeType:'image/png',data:'AA=='};
const answers=[{question:'Высота?',answer:'720 мм'}];
const props:ComposerProps={controls:null,model:'Текущий профиль',action:'Отправить',placeholder:'Задание',
  active:false,empty:false,sending:false,blocked:false,stopping:false,waiting:false,queue:false,
  pins:[],missingPin:false,incomplete:false,answers:[],onSend:async()=>{},onSent:noop,onRemovePin:noop,
  onStop:noop,onPreview:noop,onReady:noop};

it('позволяет отправить одно фото, текст или ответы, пустой ввод не отправляет',()=>{
  expect(composeInput(' ',[],{},[],[])).toBeUndefined();
  expect(composeInput('',[],{},[photo],[])).toEqual({images:[photo]});
  expect(composeInput(' Общий текст ',[],{},[],answers)).toEqual({text:' Общий текст ',answers});
});
it('привязывает каждую пометку к своей детали и сохраняет общий комментарий и ответы',()=>{
  const notes={'["a","left"]':'Светлее'};
  expect(composeInput('',pins,notes,[photo],answers)).toBeUndefined();
  expect(composeInput('В цвет корпуса',pins,notes,[photo],answers)).toEqual({
    text:'В цвет корпуса',images:[photo],answers,notes:[
      {revisionId:'a',partId:'left',text:'Светлее'},{revisionId:'a',partId:'right',text:'В цвет корпуса'}],
  });
});
it('повторный рендер требует изменения входных данных поля, а не всего журнала',()=>{
  expect(sameComposer(props,{...props})).toBe(true);
  for(const change of [{pins},{queue:true},{missingPin:true},{active:true},{answers},{onSend:async()=>{}}])
    expect(sameComposer(props,{...props,...change})).toBe(false);
});
it('показывает модель как текст и не позволяет отправить потерянную привязку',()=>{
  const html=renderToStaticMarkup(h(Composer,{...props,pins,missingPin:true,active:true,answers}));
  for(const label of ['Текущий профиль','Прикрепить фото','Остановить','Фасад №1','Фасад №2','Выберите деталь заново'])expect(html).toContain(label);
  expect(html).toMatch(/type="submit" disabled/);
  expect(html).not.toContain('<select');
});
