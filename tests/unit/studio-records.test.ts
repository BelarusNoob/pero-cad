import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { readRecords } from '../../studio/library/records.js';

const key='a'.repeat(20), sketchKey='b'.repeat(20);
const versions:string[]=[];
afterEach(async()=>{
  for(const path of versions.splice(0))await rm(path,{recursive:true,force:true});
});

function example() {
  const panel=[0,0,1,18,1,0,[0,0,0],[420,18,300],420,300];
  const move=[1,[0,0,0],[0,0,-1],250,null,null,[0],[0]];
  const group={at:0,parent:null as number|null,p:[0,1],f:[0],internal:2,box:null,n:[2,2,1,0,0,0,0,0,0,0,0,0],r:0,m:[move]};
  const edges=[[0,0,0.6,20,1,0,null]];
  const model={
    key,panels:[panel,[0,0,1,18,1,0,[0,316,0],[420,18,300],420,300]],
    objects:[[1,0,[[5,10,1,10,0,5,[0,1,0],0]]]],motion:[move],panelMarks:[1,1],edges:[edges,edges],
    groups:[group,{...group,parent:0,at:1,internal:1,n:[2,1,1,0,0,0,0,0,0,0,0,0]}],
  };
  const sketch={key:sketchKey,components:[[[420,334,300],12,6,8]],
    placements:[[null,0,false,[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]]],catalog:[['c'.repeat(24),0,[420,334,300]]]};
  const node={row:0,group:0,card:'d'.repeat(24),scope:0,family:0,evidence:0,dims:[1,420,334,300],stock:1,materials:1,roles:1,hints:0,box:false};
  const dict={labels:['Шпон'],family:['Тумба'],role:['Полка'],stock:['Плита'],fit:['Крепёж'],scope:['Модель'],evidence:['Пример'],hint:['Движение']};
  const index={version:1,dict,nodes:[node,{...node,group:1,card:'e'.repeat(24)}],pairs:[[0,1]]};
  const finish={edge:false,base:'Шпон',brand:null,decor:null,structure:null,designation:null,paint:null,matching:null,sheet:null,tags:[]};
  const assignments=[0,1].map(i=>[0,i,0,18,0,null,null,null,null,[[1,0.6,20,0,0,0,null]],i?[0]:[0,1],
    [[0,0.4,1,0,null]],null,[0,0,0,1],1,0]);
  const materials={version:1,roles:dict.role,types:dict.family,families:[0,0],codebook:[finish,{...finish,edge:true}],assignments};
  return {model,sketch,index,materials};
}

type Sample=ReturnType<typeof example>;
async function setup({model,sketch,index,materials}:Sample) {
  const directory=await mkdtemp(join(tmpdir(),'studio-catalog-'));
  versions.push(directory);
  const paths={index:join(directory,'index.json'),models:join(directory,'models.ndjson'),materials:join(directory,'materials.json')};
  let offset=0;
  const lines=[model,sketch].map(m=>JSON.stringify(m)+'\n');
  const rows=lines.map((line,i)=>{
    const row={key:i?sketchKey:key,length:Buffer.byteLength(line),offset,check:createHash('sha256').update(line).digest('hex')};
    offset+=row.length;
    return row;
  });
  const put=async()=>{
    await writeFile(paths.index,JSON.stringify({...index,rows}));
    await writeFile(paths.models,lines.join(''));
    await writeFile(paths.materials,JSON.stringify(materials));
  };
  await put();
  return {paths,rows,lines,put};
}

it('сохраняет геометрию, родство узлов, соседнюю панель, кромку, слой, ось, привязки и эскиз',async()=>{
  const sample=example();
  const expected=structuredClone(sample.materials.assignments);
  sample.materials.assignments.reverse();
  const {paths}=await setup(sample);
  expect(await readRecords(paths)).toEqual({
    dict:sample.index.dict,codebook:sample.materials.codebook,
    records:[{key,model:sample.model,nodes:sample.index.nodes,assignments:expected},
      {key:sketchKey,model:sample.sketch,nodes:[],assignments:[]}],
  });
});

it.each(['смещение','хеш','лишняя строка','неверный ключ'])('отклоняет повреждённый архив, причина «%s»',async cause=>{
  const {paths,rows,lines,put}=await setup(example());
  if(cause==='смещение')rows[1].offset--;
  if(cause==='хеш')lines[0]=lines[0].replace('420','421');
  if(cause==='лишняя строка')lines.push(lines[0]);
  if(cause==='неверный ключ')rows[0].key='1'.repeat(20);
  await put();
  await expect(readRecords(paths)).rejects.toThrow(/базы/);
});

const broken:[string,(sample:Sample)=>void][]=[
  ['порядок корневых панелей расходится с нумерацией движения',s=>{s.model.groups[0].p=[1,0];}],
  ['соседняя панель ошибочно объявлена собственной у дочернего узла',s=>{
    s.model.groups.push({...s.model.groups[1],parent:1,at:2,p:[1]});
    s.index.nodes.push({...s.index.nodes[1],group:2,card:'f'.repeat(24)});
    s.materials.families.push(0);
    s.materials.assignments[1][10]=[0,2];
  }],
  ['родитель из будущего',s=>{s.model.groups[1].parent=1;}],
  ['чужой узел',s=>{s.index.nodes[1].row=1;}],
  ['ошибочная панель',s=>{s.model.groups[0].p[1]=7;}],
  ['неизвестное крепление',s=>{s.model.groups[1].f[0]=92;}],
  ['деталь вне движения',s=>{s.model.groups[1].m[0][6]=[7];}],
  ['неизвестная деталь на оси',s=>{s.model.objects[0][2]=[[5,10,1,10,0,5,[0,1,0],50]];}],
  ['выпавший материал',s=>{s.materials.assignments.pop();}],
  ['дубликат привязки',s=>{s.materials.assignments[1][1]=0;}],
  ['чужая привязка узла',s=>{s.materials.assignments[0][10]=[0];}],
  ['кромка панели',s=>{s.materials.assignments[0][9]=[[0,0.6,20,0,0,0,null]];}],
  ['несуществующая облицовка',s=>{s.materials.assignments[1][11]=[[7,0.4,1,0,null]];}],
  ['другой справочник',s=>{s.materials.roles=['Фасад'];}],
  ['некорректная группа эскиза',s=>{s.sketch.placements[0][1]=9;}],
  ['чужая пара',s=>{s.index.pairs[0]=[0,3];}],
];
it.each(broken)('не принимает разрыв связи «%s»',async (_name,mutate)=>{
  const sample=example();
  mutate(sample);
  const {paths}=await setup(sample);
  await expect(readRecords(paths)).rejects.toThrow(/базы/);
});
