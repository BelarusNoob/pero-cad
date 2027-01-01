import { expect, it } from 'vitest';
import { comparisonRows, defaultBase, selectRows } from '../../apps/frontend/src/live/Changes.js';

const revisions = [
  {id:'root',parentId:null}, {id:'red',parentId:'root'}, {id:'red-2',parentId:'red'}, {id:'blue',parentId:'root'},
].map((r,i)=>({...r,jobId:'job-'+i,seq:i+1}));
const comparison = {
  unchanged:216, added:[{id:'p1',name:'Полка'}], removed:[{id:'rail',name:'Штанга'}],
  changed:[
    {id:'c1',name:'Фасад',previousName:'Дверца',fields:['name','material','motion']},
    {id:'c2',name:'Фасад',previousName:'Фасад',fields:['geometry','position','binding','edges','cuts']},
  ],
};

it('выбирает фактического родителя, допускает сравнение исходной редакции и исключает самосравнение',()=>{
  expect(defaultBase(revisions,'blue')).toBe('root');
  expect(defaultBase(revisions,'red-2')).toBe('red');
  expect(defaultBase(revisions,'root')).toBe('red');
  expect(defaultBase(revisions.slice(0,1),'root')).toBeUndefined();
  expect(defaultBase(revisions,'missing')).toBeUndefined();
});

it('различает добавление, удаление и изменение, показывает все свойства без кодов API',()=>{
  const rows=comparisonRows(comparison);
  expect(rows.map(r=>r.id)).toEqual(['c1','c2','p1','rail']);
  expect(rows[0].details).toContain('материал');
  expect(rows[0].details).toContain('открывание');
  expect(rows[1].details).toEqual(['геометрия','положение','привязка','кромки','обработка']);
  expect(rows[0].name).not.toEqual(rows[1].name);
  expect(rows[3]).toMatchObject({kind:'removed',id:'rail'});
  expect(comparison.changed[0].name).toBe('Фасад');
});

it('фильтрует по виду, прежнему и новому названию, идентификатору и названию свойства',()=>{
  const rows=comparisonRows(comparison);
  const match=(q:string)=>selectRows(rows,q).map(r=>r.id);
  expect(match(' двЕРЦА ')).toEqual(['c1']);
  expect(match('ФАСАД')).toEqual(['c1','c2']);
  expect(match('кромк')).toEqual(['c2']);
  expect(match('P1')).toEqual(['p1']);
  expect(selectRows(rows,'','removed').map(r=>r.id)).toEqual(['rail']);
  expect(selectRows(rows,'Фасад','added')).toEqual([]);
  expect(match(' ')).toHaveLength(4);
});

it('сохраняет выбор по sourceId при поиске среди сотен одноимённых деталей',()=>{
  const added=Array.from({length:350},(_,i)=>({id:'shelf-'+i,name:'Полка'}));
  const rows=comparisonRows({added,removed:[],changed:[],unchanged:0});
  expect(rows).toHaveLength(350);
  expect(selectRows(rows,'shelf-349')).toEqual([rows[349]]);
  expect(new Set(rows.map(r=>r.name)).size).toBe(350);
});
