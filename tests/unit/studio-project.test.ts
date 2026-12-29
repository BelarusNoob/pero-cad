import { expect, it } from 'vitest';
import { projectRecords } from '../../studio/library/project.js';
import type { Assignment, B3dModel, LibraryRecord, MaterialCode, readRecords } from '../../studio/library/records.js';

function finish(decor:string,edge=false):MaterialCode {
  return {decor,edge,base:null,brand:null,designation:null,matching:null,paint:null,sheet:null,structure:null,tags:[]};
}

function sample(key:string,row:number,at:number,material:number):LibraryRecord {
  const panel:B3dModel['panels'][number]=[0,0,1,18,1,0,[0,0,0],[420,18,300],420,300];
  const common={at,parent:null,p:[0],f:[0],internal:1,box:null,n:[1,1],r:0,m:[]};
  const groups:B3dModel['groups']=[
    common,
    {...common,at:at+1,parent:0,f:[]},
    {...common,at:at+2,parent:0,internal:0,n:[0,0]},
    {...common,at:at+3,parent:0,internal:0,n:[0,0],f:[]},
  ];
  const model:B3dModel={key,panels:[panel],objects:[[0,0,[]]],motion:[],panelMarks:[0],
    edges:[[[0,0,1,20,0,null,null]]],groups};
  const nodes=groups.map((_,group)=>({
    card:key+group,row,group,scope:0,family:0,evidence:0,dims:null,stock:0,materials:0,roles:0,hints:0,box:false,
  }));
  const assignment:Assignment=[row,0,material,18,0,null,null,null,null,[[3,1,20,0,0,null,null]],
    [at,at+1],[[4,0.2,null,null,null]],null,[0,0,0,1],1,0];
  return {key,model,nodes,assignments:[assignment]};
}

function fixture():Awaited<ReturnType<typeof readRecords>>{
  const sketch={key:'s',components:[],placements:[],catalog:[]};
  return {dict:{role:['Полка']},codebook:[finish('Исключён'),finish('Дуб'),finish('Ясень'),
    finish('Кромка',true),finish('Слой')],records:[sample('a',0,0,0),sample('b',1,4,1),
    sample('c',2,8,2),{key:'s',model:sketch,nodes:[],assignments:[]}]};
}

it('собирает автономную проекцию по ключам с полным пересчётом связей и отделки',()=>{
  const graph=fixture();
  const original=structuredClone(graph);
  const {dict,records,codebook}=projectRecords(graph,['c','s','b'],new Set(['c1','b0']));
  expect(records.map(r=>r.key)).toEqual(['c','s','b']);
  expect(codebook.map(c=>c.decor).sort()).toEqual(['Дуб','Ясень','Кромка','Слой'].sort());
  expect(records.map(r=>r.indexable)).toEqual([[0,2],[],[1,2]]);
  for(const [row,first,decor] of [[0,0,'Ясень'],[2,4,'Дуб']] as const){
    const {model,nodes,assignments}=records[row];
    if(!('groups' in model))throw new Error('Потеряны узлы.');
    expect(model.groups.map(g=>g.at)).toEqual([first,first+1,first+2,first+3]);
    expect(model.groups.map(g=>g.parent)).toEqual([null,0,0,0]);
    expect(nodes.map(n=>n.row)).toEqual([row,row,row,row]);
    expect(nodes.map(n=>n.group)).toEqual([0,1,2,3]);
    const a=assignments[0];
    expect(a[0]).toBe(row);
    expect(a[10]).toEqual([first,first+1]);
    expect(codebook[a[2]].decor).toBe(decor);
    expect(codebook[a[9][0][0]].decor).toBe('Кромка');
    expect(codebook[a[11][0][0]].decor).toBe('Слой');
  }
  expect(records[0].nodes[1].card).toBe('c1');
  expect(JSON.stringify({dict,records,codebook})).not.toContain('Исключён');
  dict.role.pop();
  codebook[0].tags.push('test');
  records[0].nodes[0].card='changed';
  expect(graph).toEqual(original);
});

it('не индексирует пустой корень и не переносит его в выборку без ключей',()=>{
  const graph=fixture();
  const blank=sample('blank',4,12,0);
  if(!('groups' in blank.model))throw new Error('Ожидалась модель B3D.');
  const root={...blank.model.groups[0],p:[],f:[],internal:0,n:[0,0]};
  blank.model={key:blank.key,groups:[root],panels:[],objects:[],motion:[],edges:[],panelMarks:[]};
  blank.nodes.length=1;
  blank.assignments=[];
  graph.records.push(blank);
  expect(projectRecords(graph,['blank'],new Set()).records[0].indexable).toEqual([]);
  expect(projectRecords(graph,[],new Set())).toEqual({dict:graph.dict,records:[],codebook:[]});
});

it('отклоняет неизвестные и повторяющиеся ключи',()=>{
  expect(()=>projectRecords(fixture(),['b','unknown'],new Set())).toThrow(/ключ/i);
  expect(()=>projectRecords(fixture(),['s','s'],new Set())).toThrow(/ключ/i);
});
