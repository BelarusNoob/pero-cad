import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it,expect} from 'vitest';
import {ItemInfo,indexParts,searchParts} from '../../apps/frontend/src/app/work/ItemInfo.js';
import type {LiveArtifact} from '../../apps/frontend/src/live/types.js';

const part:LiveArtifact['parts'][number]={id:'p1',sourceId:'src-101',name:'Фасад',color:'#abcdef',material:'Дуб',
  min:[0,0,0],max:[450,650,18]};
const artifact:LiveArtifact={parts:[part,{...part,id:'p2',sourceId:'src-102',material:'МДФ'}],issues:[],
  title:'Кухня',bounds:{min:[0,0,0],max:[900,650,18]},glb:'',b3d:'',sha256:'a'.repeat(64),
  motions:[{id:'door',label:'Шкаф 2',kind:'door',base:0,
    tracks:[{type:'hinge',partIds:['p2'],axis:[0,1,0],pivot:[0,0,0],angleDegrees:90}]}]};
const rows=indexParts(artifact);
const empty=new Set<string>();
const noop=()=>{};

it('поиск различает одноимённые детали по номеру, секции, материалу и обоим идентификаторам',()=>{
  expect(rows.map(r=>r.label)).toEqual(['Фасад №1','Фасад №2']);
  for(const term of ['Фасад №2',' ШКАФ 2 ','мдф','src-102','p2'])
    expect(searchParts(rows,term,'all',empty,empty).map(r=>r.part.id)).toEqual(['p2']);
  expect(searchParts(rows,'нет','all',empty,empty)).toEqual([]);
});
it('сочетает фильтры с поиском без перенумерации и не выбирает неоднозначную ссылку',()=>{
  const hidden=new Set(['p1']);
  expect(searchParts(rows,'фасад','moving',hidden,empty)).toEqual([rows[1]]);
  expect(searchParts(rows,'Дуб','hidden',hidden,empty)).toEqual([rows[0]]);
  expect(searchParts(rows,'','transparent',empty,hidden)).toEqual([rows[0]]);
  expect(indexParts({...artifact,parts:[part,{...part,id:'p3'}]}).every(row=>row.ambiguous)).toBe(true);
});
it('выводит фактические данные версии и объясняет отсутствие отчётов',()=>{
  const html=renderToStaticMarkup(createElement(ItemInfo,{artifact,selected:'p2',hiddenIds:empty,transparentIds:empty,
    onSelect:noop,onRestore:noop,onClose:noop}));
  for(const label of ['Сведения об изделии','Поиск по деталям','Подвижные','Фасад №2','Шкаф 2','450 × 18 × 650 мм',
    'Материалы','Присадка','Фурнитура','Источники','Проверки','Нет отчёта'])expect(html).toContain(label);
  expect(html).not.toContain('Проверено');
});
