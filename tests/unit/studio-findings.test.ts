import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Findings,reviewFindings,visibleFocus} from '../../apps/frontend/src/app/work/Findings.js';
import type {GeometryReview,LiveArtifact} from '../../apps/frontend/src/live/types.js';

const part:LiveArtifact['parts'][number]={id:'p',sourceId:'one',name:'Фасад',color:'#f00',material:'МДФ',min:[0,0,0],max:[1,1,1]};
const base:GeometryReview={coverage:'checked',examined:1,notes:[],findings:[]};
const conflict:GeometryReview={...base,coverage:'partial',findings:[{kind:'overlap',partIds:['one','two'],volumeMm3:35}]};
const model=(geometryReview?:GeometryReview):LiveArtifact=>({title:'Тумба',parts:[part,{...part,id:'q',sourceId:'two'}],bounds:part,
  motions:[],issues:[],sha256:'c'.repeat(64),b3d:'',glb:'',geometryReview});
const render=(artifact:LiveArtifact)=>renderToStaticMarkup(createElement(Findings,{artifact,onInspect:()=>{}}));

it('не смешивает частичную проверку и найденную проблему, показывает только однозначную пару',()=>{
  const artifact=model(conflict);
  const html=render(artifact);
  for(const s of ['Не хватает данных','Возможное пересечение','Фасад №1','Фасад №2','Осмотреть узел'])expect(html).toContain(s);
  const focus=reviewFindings(artifact).issues[0].focus!;
  expect(visibleFocus(artifact,focus)).toEqual(['p','q']);
  expect(visibleFocus({...artifact},focus)).toBeUndefined();
  artifact.parts.push({...part,id:'other'});
  expect(reviewFindings(artifact).issues[0].focus).toBeUndefined();
  expect(render(artifact)).toContain('Нет однозначной связи');
});

it('полная проверка геометрии не разрешает производство, непроверенные пары не считаются исправными',()=>{
  expect(render(model(base))).toContain('Проверено пар');
  for(const report of [base,undefined,{...base,coverage:'unavailable' as const},{...base,examined:0}]){
    const html=render(model(report));
    expect(html).toContain('Независимая проверка недоступна');
    expect(html).not.toMatch(/download=|Скачать B3D|Готово к производству|>Проверено</);
    if(!report?.examined||report.coverage==='unavailable')expect(html).toContain('Не хватает данных');
  }
});

it('различает зазор и помеху при движении без запуска механизма',()=>{
  const artifact=model({...base,contacts:{coverage:'checked',unconnected:['one'],examined:1,notes:[],pairs:[]},
    motion:{coverage:'partial',examined:2,notes:[],motions:[],findings:[{motionId:'d',partIds:['two','one'],fraction:.6,volumeMm3:2}]}});
  artifact.motions=[{kind:'door',id:'d',label:'Дверь',base:0,tracks:[]}];
  const html=render(artifact);
  for(const text of ['Зазор','Помеха при открывании','60%','Ход механизма не подтверждён'])expect(html).toContain(text);
  expect(reviewFindings(artifact).issues.map(i=>i.focus?.partIds)).toEqual([['p'],['q','p']]);
});
