import { expect, it } from 'vitest';
import { canExtract, copyCandidate, extract } from '../../studio/library/extract.js';
import type { SnapshotData } from '../../studio/library/snapshot.js';
import type { B3dModel, MaterialCode } from '../../studio/library/records.js';

it('подтверждает возможность переноса исходных плит без взаимных пересечений',()=>{
  const {record,model}=sample();
  const found=copyCandidate(record,1)!;
  expect(found).toEqual({size:[400,118,260],panelCount:2,contacts:1,isBox:false});
  found.size[0]=0;
  expect(copyCandidate(record,1)?.size[0]).toBe(400);
  model.panels[2][6][1]-=10;
  expect(copyCandidate(record,1)).toBeUndefined();
  expect(copyCandidate(record,99)).toBeUndefined();
});

function sample(){
  const base={at:0,parent:null,p:[0,1,2],internal:3,f:[0],box:null,n:[3,3],r:0,m:[]};
  const model:B3dModel={key:'a',panels:[
    [0,0,3,18,0,0,[0,0,0],[18,600,300],600,300],
    [1,0,3,18,1,0,[80,40,120],[400,18,260],400,260],
    [2,0,7,16,0,1,[80,58,120],[370,100,16],370,100],
  ],panelMarks:[0,0,0],edges:[[],[[0,2,0.6,20,1,1,null]],[]],
  objects:[[12,1,[[5,12,257,90,58,121,-2,1],[4,20,0,100,60,120,[80,60,120],2,0],[3,10,0]],
      0,85,58,121,0,0,0,1]],motion:[],
  groups:[base,{...base,at:1,parent:0,p:[2,1,0],internal:2,n:[2,2],
      m:[[3,[10,18,1],[0,0,-200],null,null,1,[1],[0]]]}]};
  const finish:MaterialCode={edge:false,base:'МДФ',brand:null,decor:null,structure:null,
    designation:'Дуб',paint:null,matching:null,sheet:null,tags:[]};
  const data:SnapshotData={
    version:1,sketches:[],
    sources:[{key:'a',format:'b3d',links:[{project:'private',product:'hidden',priority:'engineering'}]}],
    dict:{role:['Боковина','Полка','Панель'],fit:['guide'],evidence:['partial']},
    codebook:[finish,{...finish,edge:true,designation:'Кромка'}, {...finish,designation:'Шпон'}],
    records:[{key:'a',model,indexable:[0,1],nodes:model.groups.map((g,group)=>({
      row:0,group,card:'private',scope:0,family:0,evidence:0,dims:null,stock:1,roles:1,materials:1,hints:0,box:false,
    })),assignments:model.panels.map((p,i)=>[
      0,i,0,p[3],p[0],null,null,null,null,i===1?[[1,0.6,20,0,2,1,null]]:[],[0],
      i===1?[[2,0.4,1,0,90]]:[],null,[0,0,0,1],p[2],0,
    ])}],
  };
  return {data,model,record:data.records[0]};
}

it('возвращает только собственные панели в координатах узла и сохраняет сведения об их обработках',()=>{
  const {data,record}=sample();
  const saved=structuredClone(data);
  expect(canExtract(record,1)).toBe(true);
  const piece=extract(data,'N:a:1');
  expect(piece.origin).toEqual([80,40,120]);
  expect(piece.parts).toMatchObject([
    {id:'P:a:2',min:[0,18,0],max:[370,118,16],thickness:16,role:'Панель',plane:'xy',
      material:'D:0',flags:7,cutCount:1,unresolved:true},
    {id:'P:a:1',min:[0,0,0],max:[400,18,260],thickness:18,role:'Полка',plane:'xz',
      edges:[{material:'D:1',thickness:0.6,width:20,segment:2}],layers:[{material:'D:2',thickness:0.4}]},
  ]);
  expect(piece.parts).toHaveLength(2);
  expect(piece.neighbours).toEqual(['P:a:0']);
  expect(piece.materials['D:1'].designation).toBe('Кромка');
  expect(piece.issues.join(' ')).toMatch(/обработ/i);
  expect(piece.issues.join(' ')).toMatch(/кром/i);
  expect(JSON.stringify(piece)).not.toMatch(/hidden|private/);
  piece.parts[0].min[0]=42;
  piece.materials['D:1'].designation='Изменено';
  expect(data).toEqual(saved);
});

it('различает глобальные оси и локальные движения, ссылки на свои детали и соседние опоры',()=>{
  const {data}=sample();
  const piece=extract(data,'N:a:1');
  expect(piece.fittings[0]).toMatchObject({
    id:'F:a:0',position:[5,18,1],hints:['guide'],
    axisCandidates:[
      {diameter:5,depth:12,mode:1,contour:true,start:[10,18,1],end:[10,6,1],targets:['P:a:1']},
      {start:[20,20,0],end:[0,20,0],targets:['P:a:2','P:a:0']},
      {start:null,end:null,targets:[]},
    ],
  });
  expect(piece.motions).toMatchObject([{kind:'translation',origin:[10,18,1],
    vector:[0,0,-200],parts:['P:a:1'],fittings:['F:a:0']}]);
  expect(piece.issues.join(' ')).toMatch(/присад/i);
  expect(piece.issues.join(' ')).toMatch(/движ/i);
});

it('поддерживает все три плоскости и не принимает чужие или скрытые узлы',()=>{
  const {data,record}=sample();
  expect(extract(data,'N:a:0').parts[0].plane).toBe('yz');
  record.indexable=[0];
  expect(canExtract(record,1)).toBe(false);
  for(const ref of ['M:a','P:a:0','N:a:1','N:a:-1','N:b:0','N:a:01','N:a:2','N:../a:0'])
    expect(()=>extract(data,ref)).toThrow(/ссылк|узел/i);
});

it.each([
  [1,'контур'],[2,'позиц'],[11,'гнут'],[0,'позиц'],
] as const)('не выдаёт прямоугольный заменитель при флагах %i',(flags,issue)=>{
  const {model,data,record}=sample();
  model.panels[1][2]=flags;
  expect(canExtract(record,1)).toBe(false);
  expect(()=>extract(data,'N:a:1')).toThrow(new RegExp('P:a:1.*'+issue+'.*программ','i'));
});

it('отклоняет отсутствие собственных панелей и пропущенные части узла',()=>{
  const {model,data,record}=sample();
  const group=model.groups[1];
  group.n[0]=3;
  expect(canExtract(record,1)).toBe(false);
  expect(()=>extract(data,'N:a:1')).toThrow(/прочитан/i);
  group.n[0]=group.internal=0;
  expect(canExtract(record,1)).toBe(false);
  expect(()=>extract(data,'N:a:1')).toThrow(/собственн/i);
});

it('сверяет толщину и плоскость с фактическими габаритами, включая перевёрнутую панель',()=>{
  const {model,data,record}=sample();
  const p=model.panels[1];
  p[8]=260;p[9]=400;
  expect(canExtract(record,1)).toBe(true);
  p[8]=259;
  expect(canExtract(record,1)).toBe(false);
  expect(()=>extract(data,'N:a:1')).toThrow(/P:a:1/);
  p[8]=260;p[3]=16;
  expect(canExtract(record,1)).toBe(false);
  expect(()=>extract(data,'N:a:1')).toThrow(/P:a:1/);
});
