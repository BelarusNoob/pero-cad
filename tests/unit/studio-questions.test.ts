import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Questions,answerList,chooseAnswer,delegateAll,digitIndex} from '../../apps/frontend/src/app/work/Questions.js';
import type {Question} from '../../apps/frontend/src/live/types.js';

const list:Question[]=[{question:'Какая высота?',options:['720 мм','900 мм'],imageIndex:0,view:'front'},
  {question:'Какой материал?',options:['Дуб']}];
const noop=()=>{};
const render=(interactive=true)=>renderToStaticMarkup(createElement(Questions,{list,interactive,values:{},change:noop,
  imageId:'photo',imageUrl:()=>'/current-image',view:noop,onView:noop,sending:false,apply:noop}));

it('показывает один текущий вопрос с реальным вложением, счётчиком и вариантами',()=>{
  const html=render();
  for(const s of ['Какая высота?','1/2','720 мм','900 мм','Свой ответ','Пусть PERO выберет','Доверить все ответы PERO','/current-image','Фасад'])
    expect(html).toContain(s);
  expect(html).not.toContain('Какой материал?');
  const history=render(false);
  expect(history).toContain('Какой материал?');
  expect(history).not.toMatch(/<button|<textarea/);
});
it('возврат, правка и отмена меняют только выбранный вопрос, порядок ответов соответствует порядку группы',()=>{
  const a=chooseAnswer({},1,{kind:'custom',text:'Зелёный'});
  const b=chooseAnswer(a,0,{kind:'option',index:0});
  const c=chooseAnswer(b,0,{kind:'option',index:1});
  expect(answerList(list,b).map(v=>v.answer)).toEqual(['720 мм','Зелёный']);
  expect(answerList(list,c)).toEqual([{question:list[0].question,answer:'900 мм'},{question:list[1].question,answer:'Зелёный'}]);
  expect(answerList(list,chooseAnswer(c,0,undefined))).toEqual([{question:list[1].question,answer:'Зелёный'}]);
  expect(answerList(list,chooseAnswer({},0,{kind:'custom',text:'  '}))).toEqual([]);
});
it('доверие одному вопросу и всей группе передаётся существующим текстовым контрактом',()=>{
  const one=chooseAnswer({},0,{kind:'delegate'});
  expect(answerList(list,one)).toEqual([{question:'Какая высота?',answer:'Пусть PERO выберет'}]);
  expect(answerList(list,delegateAll(list))).toEqual(list.map(q=>({question:q.question,answer:'Пусть PERO выберет'})));
});
it('цифры не изменяют выбор при вводе текста, модификаторах и вне диапазона',()=>{
  expect(digitIndex('2',4,false,false)).toBe(1);
  expect(digitIndex('2',4,true,false)).toBeUndefined();
  expect(digitIndex('2',4,false,true)).toBeUndefined();
  for(const key of ['0','5','a','F1','12'])expect(digitIndex(key,4,false,false)).toBeUndefined();
});
