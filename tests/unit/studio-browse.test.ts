import { expect, it } from 'vitest';
import { browse } from '../../studio/library/browse.js';
import type { SnapshotData } from '../../studio/library/snapshot.js';
import type { B3dModel, MaterialCode } from '../../studio/library/records.js';

function sample(): SnapshotData {
  const panel:B3dModel['panels'][number]=[0,0,1,18,1,0,[10,20,30],[400,18,250],400,250];
  const base={at:0,parent:null,p:[0,1],f:[0],internal:2,box:null,n:[2,2],r:0,m:[]};
  const groups:B3dModel['groups']=[base,
    {...base,at:1,parent:0,p:[1,0],internal:1,n:[1,1],
      m:[[1,[0,0,0],[0,0,-1],220,null,2,[0],[0]]]},
    {...base,at:2,parent:0,p:[0],internal:1,n:[1,1],f:[]}];
  const model:B3dModel={key:'a',panels:[panel,[0,0,0,18,0,0,[0,0,0],[410,18,250],410,250]],
    objects:[[1,2,[[5,15,0,120,0,75,[0,1,0],1],[2,4,0]]]],motion:[],groups,
    edges:[[[0,2,0.6,20,1,0,null]],[]],panelMarks:[1,0]};
  const nodes=groups.map((_,group)=>({
    card:'secret-card-'+group,row:0,group,scope:group?1:0,family:0,evidence:0,dims:[1,500,700,400] as [number,number,number,number],
    stock:1,materials:1,roles:1,hints:2,box:false,
  }));
  const finish:MaterialCode={edge:false,base:'МДФ',brand:'Марка',decor:'Орех',designation:'X101',
    structure:'Матовая',paint:null,matching:null,sheet:null,tags:[]};
  const source={project:'private-project',product:'private-product',priority:'production' as const};
  return {
    version:1,
    dict:{labels:['Шпон'],family:['Тумба'],scope:['Модель','Сборка'],evidence:['Пример'],stock:['Плита'],
      role:['Полка'],hint:['Дверь','Ящик'], fit:['Ручка','Направляющая']},
    records:[{key:'a',model,nodes,indexable:[0,1],assignments:[
      [0,0,0,18,0,0,90,null,null,[[1,0.6,20,0,2,0,null]],[0,2],[[2,0.4,1,0,null]],null,[0,0,0,1],1,0],
      [0,1,0,18,0,null,null,null,null,[],[0,1],[],null,[0,0,0,1],0,0],
    ]},{key:'b',model:{key:'b',components:[[[100,200,300],12,6,8]],placements:[[null,0,true,Array(16).fill(0)]],
      catalog:[['secret-sketch',0,[100,200,300]]]},nodes:[],assignments:[],indexable:[]}],
    codebook:[finish,{...finish,edge:true,designation:'E20'},{...finish,designation:'L05'}],
    sources:[{key:'a',format:'b3d',links:[source]},{key:'b',format:'skp',links:[source]}],
    sketches:[{group:'private-group',ambiguous:true,relation:'sameRecordOnly',modelKeys:['a','b'],
      images:[{ref:'image',hash:'secret-hash'}]}],
  };
}

it('связывает модель, эскиз и детали узла без придания связи статуса подтверждённого совпадения',()=>{
  const data=sample();
  const model=browse(data,{ref:'M:a'});
  expect(model).toMatchObject({root:'N:a:0',priority:'production',nodes:{total:2},
    sketches:{items:[{ref:'I:image',relation:'sameRecordOnly',ambiguous:true}]}});
  const group=browse(data,{ref:'N:a:1'});
  expect(group).toMatchObject({parent:'N:a:0',family:'Тумба',scope:'Сборка',hints:['Ящик'],
    panels:{items:[{ref:'P:a:1'}]},neighbours:{items:[{ref:'P:a:0'}]},fittings:{items:[{ref:'F:a:0'}]},
    motions:{items:[{kind:'translation',panels:{items:['P:a:1']},fittings:{items:['F:a:0']}}]},
    sketches:{items:[{ref:'I:image'}]}});
  const sketch=browse(data,{ref:'I:image'});
  expect(sketch).toMatchObject({relation:'sameRecordOnly',ambiguous:true,models:{items:['M:a','M:b']}});
  const skp=browse(data,{ref:'M:b'});
  expect(skp).toMatchObject({format:'skp',components:{items:[{sizeMm:[100,200,300]}]},placements:{total:1}});
  expect(JSON.stringify({model,group,sketch,skp})).not.toMatch(/secret|private|N:a:2/);
});

it('раскрывает панель, кромку, облицовку и код декора с обратными ссылками и пагинацией',()=>{
  const data=sample();
  const part=browse(data,{ref:'P:a:0'});
  expect(part).toMatchObject({role:'Полка',stock:'Плита',thickness:18,material:{ref:'D:0',designation:'X101'},
    modelMinXYZ:[10,20,30],edges:{items:[{ref:'D:1',thickness:0.6,segment:2}]},
    layers:{items:[{ref:'D:2',thickness:0.4}]},nodes:{items:['N:a:0']}});
  expect(browse(data,{ref:'P:a:1'})).toMatchObject({modelMinXYZ:null,possibleFittings:{items:['F:a:0']}});
  expect(browse(data,{ref:'D:0',limit:1})).toMatchObject({
    designation:'X101',examples:{items:[{ref:'P:a:0',use:'panel'}],total:2,next:1}});
  expect(browse(data,{ref:'D:0',offset:1,limit:1})).toMatchObject({examples:{items:[{ref:'P:a:1'}],next:null}});
  expect(browse(data,{ref:'D:1'})).toMatchObject({examples:{items:[{ref:'P:a:0',use:'edge'}]}});
  expect(browse(data,{ref:'D:2'})).toMatchObject({examples:{items:[{ref:'P:a:0',use:'layer'}]}});
});

it('выдаёт только кандидаты осей и панелей, без подтверждения сверления',()=>{
  const data=sample();
  expect(browse(data,{ref:'F:a:0'})).toMatchObject({
    hints:['Направляющая'],axisCandidates:{items:[
      {diameter:5,depth:15,targets:{items:['P:a:1']}},
      {diameter:2,depth:4,start:null,targets:{items:[]}},
    ]}});
});

it('запрещает исключённые узлы и объекты без доступных узлов даже при известной ссылке',()=>{
  const data=sample();
  expect(()=>browse(data,{ref:'N:a:2'})).toThrow();
  data.records[0].indexable=[];
  for(const ref of ['N:a:0','F:a:0','P:a:0'])expect(()=>browse(data,{ref})).toThrow();
  expect(browse(data,{ref:'D:0'})).toMatchObject({examples:{total:0}});
});

it('не раскрывает чужие ссылки и отклоняет несуществующие номера и некорректные страницы',()=>{
  for(const ref of ['M:../a','I:secret-hash','N:a:-1','P:b:0','F:a:0:1','D:3','P:a:4','D:00','M:missing'])
    expect(()=>browse(sample(),{ref})).toThrow();
  for(const option of [{limit:0},{limit:NaN},{limit:1.6},{offset:-1},{offset:Infinity}])
    expect(()=>browse(sample(),{ref:'M:a',...option})).toThrow();
});
