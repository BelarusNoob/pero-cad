import { expect, it } from 'vitest';
import { documents, search } from '../../studio/library/search.js';
import type { SnapshotData } from '../../studio/library/snapshot.js';
import type { B3dModel, MaterialCode } from '../../studio/library/records.js';

const dict={
  scope:['model','assembly','mechanism'], evidence:['observed','partial'],
  family:['Тумба','Шкаф','Ящик','Неиндексируемое'], role:['front','side'],
  labels:['Массив'],stock:['Шпон'],hint:['hinge','drawer'],fit:['guide'],
};
function material(decor:string,designation:string):MaterialCode {
  return {edge:false,brand:'Гамма',base:'Шпон',decor,designation,structure:'ST8',
    paint:null,matching:null,sheet:null,tags:[]};
}

function record(key:string,row:number,width:number,material:number):SnapshotData['records'][number] {
  const base={at:0,parent:null,p:[0,1],internal:2,f:[0],box:null,n:[0,2],r:0,m:[]};
  const model:B3dModel={
    key,panels:[[0,0,1,18,0,0,[0,0,0],[width,690,18]],[1,0,1,18,0,0,[0,0,0],[18,690,380]]],
    objects:[[0,1,[]]],edges:[[],[]],motion:[],panelMarks:[0,0],
    groups:[base,{...base,at:1,parent:0,internal:1,n:[0,1]},{...base,at:2,parent:0},
      {...base,at:3,parent:0,internal:1,n:[0,1]}],
  };
  return {
    key,model,indexable:[0,1,3],nodes:model.groups.map((g,i)=>({
      row,group:i,card:'private-'+key+i,scope:i?1:0,evidence:0,
      family:i===2?3:i?2:row?1:0,dims:i===1?null:[i?2:1,width,690,380],
      hints:i?2:1,box:false,materials:0,roles:1,stock:1,
    })),
    assignments:[
      [row,0,material,18,0,null,null,null,null,[[2,1,20,0,0,null,null]],[0,1,2,3],[],null,[0,0,0,1],1,0],
      [row,1,3,18,1,null,null,null,null,[],[0,2],[[4,1,null,null,null]],null,[0,0,0,1],1,0],
    ]
  };
}

it('фильтрует доступные раскладки и даёт корректную ссылку и для корневой модели',()=>{
  const data=fixture();
  const model=data.records[0].model as B3dModel;
  model.panels=[
    [0,0,3,18,0,0,[0,0,0],[600,690,18],600,690],
    [1,0,3,18,0,0,[0,0,18],[18,690,380],690,380],
  ];
  model.groups[0].n=[2,2];
  model.groups[1].n=[1,1];
  model.groups[1].box=[1];
  const before=documents(data);
  const hits=search(data,{copyable:true}).items;
  expect(hits).toHaveLength(2);
  expect(hits).toContainEqual(expect.objectContaining({ref:'M:alpha',
    layout:{ref:'N:alpha:0',size:[600,690,398],panelCount:2,contacts:1,isBox:false}}));
  expect(hits).toContainEqual(expect.objectContaining({ref:'N:alpha:1',
    layout:{ref:'N:alpha:1',size:[600,690,18],panelCount:1,contacts:0,isBox:true}}));
  expect(search(data,{copyable:true,kind:'node'}).items.map(h=>h.ref)).toEqual(['N:alpha:1']);
  expect(search(data,{copyable:true,kind:'image'}).items).toEqual([]);
  expect(search(data,{copyable:false})).toEqual(search(data,{}));
  expect(documents(data)).toEqual(before);
  model.panels[1][6][2]=5;
  expect(search(data,{copyable:true,kind:'model'}).items).toEqual([]);
});

function fixture():SnapshotData {
  const a=record('alpha',0,600,0);
  const b=record('beta',1,710,1);
  const omitted=record('omit',2,800,0);
  omitted.indexable=[];
  const records=[a,b,omitted];
  return {version:1,dict,records,codebook:[
    material('H123','Бук'),material('H1230','Орех'),
    {...material('K01','Кромка'),edge:true},material('L02','Дуб'),
    {...material('L04','Краска'),paint:'RAL 9001'},
  ],sources:records.map(({key},i)=>({key,format:'b3d',
    links:[{priority:i?'production':'engineering',project:'private-project',product:'private-product'}]})),
    sketches:[{group:'private-legacy',modelKeys:['alpha'],images:[{ref:'photo',hash:'secret-hash'}],
      ambiguous:true,relation:'sameRecordOnly'}]};
}

it('создаёт только доступные документы, сохраняет русские названия технических признаков без внутренних ID',()=>{
  const docs=documents(fixture());
  expect(new Set(docs.map(d=>d.ref)).size).toBe(docs.length);
  expect(docs.map(d=>d.ref)).toEqual(expect.arrayContaining(['M:alpha','N:alpha:1','I:photo','D:0']));
  expect(docs.map(d=>d.ref)).not.toContain('N:alpha:2');
  expect(JSON.stringify(docs)).not.toMatch(/private-|secret-|omit|Неиндексируемое/);
  const values=docs.find(d=>d.ref==='M:alpha')!.text.toLowerCase();
  expect(values).toContain('тумба');
  expect(values).toContain('петл');
  expect(values).toContain('направляющ');
  expect(values).toContain('бук');
});

it('ищет по токенам описания и части размеров, не подставляет отсутствующий габарит и различает источник данных',()=>{
  const data=fixture();
  const result=search(data,{text:'ШКАФ орех',kind:'model',size:{height:690}}).items;
  expect(result[0]).toMatchObject({ref:'M:beta',size:{width:710,height:690,depth:380}, priority:'production'});
  expect(result[0].description).toContain('Орех');
  expect(search(data,{size:{width:602},kind:'model'}).items[0].ref).toBe('M:alpha');
  expect(search(data,{size:{width:715},kind:'node'}).items.map(r=>r.ref)).toEqual(['N:beta:3','N:alpha:3']);
  expect(search(data,{text:'СовершенноПостороннее',kind:'model'}).items).toEqual([]);
});

it('сопоставляет полный артикул, название, кромку и слой, но не соседние детали сборки',()=>{
  const data=fixture();
  expect(search(data,{article:' h123 '}).items.map(r=>r.ref)).not.toContain('D:1');
  expect(search(data,{article:'гамма h123 st8',kind:'material'}).items.map(r=>r.ref)).toEqual(['D:0']);
  expect(search(data,{article:'H12',kind:'model'}).items).toEqual([]);
  expect(search(data,{text:'орех',kind:'material'}).items[0].ref).toBe('D:1');
  expect(search(data,{article:'K01',kind:'node'}).items.length).toBeGreaterThan(0);
  expect(search(data,{article:'RAL 9001',kind:'node'}).items).toEqual([]);
  expect(search(data,{article:'ral 9001',kind:'model'}).items).toHaveLength(2);
  expect(search(data,{article:'H123',kind:'model'},{semantic:new Map([['M:beta',1]])}).items.map(r=>r.ref)).toEqual(['M:alpha']);
});

it('объединяет ранги текста, размера, смысла и изображения и объясняет косвенную связь эскиза',()=>{
  const scores={visual:new Map([['I:photo',.93],['M:omit',1],['I:unknown',1]]),
    semantic:new Map([['M:alpha',.92],['M:beta',.64],['N:alpha:2',.99],['M:omit',.98]])};
  const result=search(fixture(),{text:'шкаф',kind:'model',size:{width:600}},scores);
  expect(result.items[0].ref).toBe('M:alpha');
  const json=JSON.stringify(result.items[0]);
  expect(json).toContain('I:photo');
  expect(json).toContain('sameRecordOnly');
  expect(json).toContain('ambiguous');
  expect(json).not.toMatch(/private-|secret-/);
  const images=search(fixture(),{kind:'image'},scores).items;
  expect(images.map(r=>r.ref)).toEqual(['I:photo']);
  expect(JSON.stringify(search(fixture(),{},scores))).not.toMatch(/omit|unknown|N:alpha:2/);
});

it('находит разрешённые узлы по изображению родительского изделия только в поиске узлов',()=>{
  const data=fixture();
  const scores={visual:new Map([['I:photo',1],['I:missing',1]])};
  const nodes=search(data,{kind:'node'},scores);
  expect(nodes.items.map(item=>item.ref).sort()).toEqual(['N:alpha:1','N:alpha:3']);
  for (const item of nodes.items)expect(item.visual).toEqual({
    ref:'I:photo',score:1,relation:'sameRecordOnly',ambiguous:true,viaModel:'M:alpha',match:'parentImageOnly',
  });
  const all=search(data,{},scores);
  expect(all.items.map(item=>item.ref).sort()).toEqual(['I:photo','M:alpha']);
  expect(all.items.find(item=>item.ref==='M:alpha')?.visual).not.toHaveProperty('viaModel');
  data.records[0].indexable=[1,3];
  expect(search(data,{kind:'node'},scores).total).toBe(0);
});

it('показывает инженерные источники по приоритету, не забивает первую страницу повторами и листает стабильно',()=>{
  const data=fixture();
  const all=search(data,{kind:'node',text:'ящик'});
  const ids=all.items.map(r=>r.ref);
  expect(ids[0]).toMatch(/^N:beta:/);
  expect(ids[1]).toMatch(/^N:alpha:/);
  expect(all.total).toBe(4);
  const page=search(data,{kind:'node',text:'ящик',limit:2});
  expect(page.next).toBe(2);
  const tail=search(data,{kind:'node',text:'ящик',limit:2,offset:page.next!});
  expect([...page.items,...tail.items]).toEqual(all.items);
  expect(tail.next).toBeNull();
});

it('не возвращает произвольные объекты при пустом источнике сходства или недопустимой геометрии',()=>{
  const data=fixture();
  expect(search(data,{},{visual:new Map([['I:missing',.9]])}).total).toBe(0);
  expect(search(data,{},{semantic:new Map([['M:alpha',Number.NaN]])}).total).toBe(0);
  expect(()=>search(data,{size:{height:0}})).toThrow();
  expect(()=>search(data,{offset:-1})).toThrow();
  expect(()=>search(data,{limit:0})).toThrow();
});
