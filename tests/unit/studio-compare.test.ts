import { fileURLToPath } from 'node:url';
import { expect,it } from 'vitest';
import { hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { compare } from '../../studio/agent/compare.js';
import type { Snapshot } from '../../studio/agent/workspace.js';
import { makeArtifact } from '../../studio/kernel/artifact.js';
import type { KernelScene } from '../../studio/kernel/runtime/result.js';

function example():KernelScene {
  return {
    name:'Тест',units:'mm',modules:[{id:'m',name:'Корпус'}],
    materials:[
      {id:'oak',name:'Дуб',color:'#A06432'},
      {id:'finish',name:'Шпон',color:'#AE6622'},
    ],
    groups:[{id:'slide',name:'Блок',moduleId:'m',linearMotion:{origin:[0,0,0],delta:[0,0,-200]}}],
    explicitGroupFrames:true,
    panels:[
      {id:'face',name:'Фасад',materialId:'oak',moduleId:'m',groupId:'slide',plane:'xy',
        min:[0,0,0],max:[100,80,18],edges:[{materialId:'finish',contourIndex:0,segmentIndex:0,thickness:1,width:20}],
        holes:[{name:'Выборка',face:'max',center:[20,20],depth:10,diameter:6}],
        contours:[[
          {type:'line',start:[0,0],end:[100,0]},{type:'line',start:[100,0],end:[100,80]},
          {type:'line',start:[100,80],end:[0,80]},{type:'line',start:[0,80],end:[0,0]},
        ],[{type:'circle',center:[50,40],radius:5}]]},
      {id:'curve',name:'Гиб',materialId:'oak',moduleId:'m',plane:'xy',min:[200,0,0],max:[300,80,100],edges:[],holes:[],
        bend:{center:[200,0],outerRadius:100,thickness:16,startDegrees:0,arcDegrees:90}},
    ],
    solids:[{id:'handle',name:'Ручка',materialId:'oak',moduleId:'m',groupId:'slide',
      frame:{origin:[40,30,18],rotation:[0,0,0,1]},min:[35,25,18],max:[45,35,38],
      geometry:{kind:'turned',profile:[
        {type:'line',start:[0,0],end:[5,0]},{type:'line',start:[5,0],end:[5,20]},
        {type:'line',start:[5,20],end:[0,20]},{type:'line',start:[0,20],end:[0,0]},
      ]}}],
  };
}

// Изолируем независимые изменения программы и измерений. Полный экспорт проверяется в последнем тесте.
function sample(): Snapshot {
  const scene=example();
  const solids=scene.solids!;
  const parts=[...scene.panels,...solids].map(p=>({
    id:p.id,type:'geometry' in p?2001:4002,bounds:{min:[...p.min],max:[...p.max]},
    thickness:'geometry' in p?null:p.bend?.thickness??18,
    worldMatrixColumnMajor:[1,0,0,0,0,1,0,0,0,0,1,0,...p.min,1],
    edges:p.id==='face'?[{material:'Шпон',thickness:1,width:20,contourIndex:0,segmentIndex:0,nativeIndex:0}]:[],
    cuts:p.id==='face'?[{type:'TFurnCut',entry:[20,20,18],direction:[0,0,-1],depth:10,diameter:6,face:'max'}]:[],
    segments:[],development:null,bend:null,turned:null,
  }));
  const slides=[{id:'slide',origin:[0,0,0],delta:[0,0,-200],movingIds:['handle','face']}];
  return {result:{scene},artifact:{readback:{verified:true,parts,slides}}} as unknown as Snapshot;
}

it('сопоставляет детали по ID, не зависит от порядка, игнорирует шум записи и знак кватерниона',()=>{
  const a=sample(),b=structuredClone(a);
  b.result.scene.panels.reverse();
  b.result.scene.materials.reverse();
  b.result.scene.panels[0].min[0]+=.001;
  b.result.scene.panels[0].max[0]+=.001;
  b.result.scene.solids![0].frame.rotation=[0,0,0,-1];
  b.artifact.readback.parts.reverse();
  b.artifact.readback.slides[0].movingIds.reverse();
  expect(compare(a,b)).toEqual({added:[],removed:[],changed:[],unchanged:['curve','face','handle']});
});

it('различает новый ID, удаление и правку нескольких полей исходной детали',()=>{
  const a=sample(),b=structuredClone(a);
  const scene=b.result.scene;
  scene.panels[1].id='new';
  b.artifact.readback.parts[1].id='new';
  scene.panels[0].name='Фасад 2';
  scene.panels[0].materialId='finish';
  scene.panels[0].groupId=undefined;
  b.artifact.readback.slides[0].movingIds=['handle'];
  expect(compare(a,b)).toEqual({added:['new'],removed:['curve'],unchanged:['handle'],
    changed:[{id:'face',fields:['name','material','binding','motion']}]});
});

it('различает смену направления волокон и поворот проекции при неизменной форме',()=>{
  const a=sample(),b=structuredClone(a);
  a.result.scene.panels[0].grain='u';
  b.result.scene.panels[0].grain='v';
  expect(compare(a,b).changed).toEqual([{id:'face',fields:['material']}]);
  b.result.scene.panels[0].grain='u';
  for(const copy of [a,b])copy.result.scene.materials[0].decor={id:'oak-veneer',rotationDeg:0};
  b.result.scene.materials[0].decor!.rotationDeg=90;
  expect(compare(a,b).changed).toEqual(['curve','face','handle'].map(id=>({id,fields:['material']})));
});

it('связывает цвет материала и кромки со всеми зависимыми деталями',()=>{
  const a=sample(),b=structuredClone(a);
  b.result.scene.materials[0].color='#BD4521';
  b.result.scene.materials[1].color='#118899';
  expect(compare(a,b).changed).toEqual([{id:'curve',fields:['material']},{id:'face',fields:['material','edges']},
    {id:'handle',fields:['material']}]);
});

it('отмечает только движение всех членов блока без переноса их геометрии',()=>{
  const a=sample(),b=structuredClone(a);
  b.artifact.readback.slides[0].delta[2]-=20;
  expect(compare(a,b).changed).toEqual([{id:'face',fields:['motion']},{id:'handle',fields:['motion']}]);
});

it('обнаруживает правку профиля, дуги и сквозного отверстия при тех же габаритах',()=>{
  const a=sample(),b=structuredClone(a);
  b.result.scene.solids![0].geometry.profile[0].end[0]-=1;
  b.result.scene.panels[1].bend!.arcDegrees-=1;
  b.result.scene.panels[0].contours![1][0].radius+=1;
  expect(compare(a,b).changed).toEqual([{id:'curve',fields:['geometry']},{id:'face',fields:['cuts']},
    {id:'handle',fields:['geometry']}]);
});

it('сравнивает записанную обработку и кромку независимо от исходного задания',()=>{
  const a=sample(),b=structuredClone(a);
  const face=b.artifact.readback.parts[0];
  face.edges[0].width=21;
  face.cuts[0].depth+=.002;
  expect(compare(a,b).changed).toEqual([{id:'face',fields:['edges','cuts']}]);
});

it('учитывает считанное покрытие и игнорирует локальные номера материалов просмотрщика',()=>{
  const a=sample();
  a.artifact.scene={units:'mm',name:'Тест',modules:a.result.scene.modules,
    bounds:{min:[0,0,0],max:[300,80,100]},
    materials:[{id:'m1',sourceMaterialId:'oak',kind:'board',unit:'м²',thickness:18,color:'#a06432',name:'Дуб'}],
    panels:a.result.scene.panels.map(p=>({...p,edges:[],sourcePartId:p.id,id:'b3d-'+p.id,role:'sample',materialId:'m1'}))};
  const b=structuredClone(a);
  b.artifact.scene.materials[0].id='m8';
  b.artifact.scene.panels.reverse();
  b.artifact.scene.panels.forEach(p=>{p.materialId='m8';});
  expect(compare(a,b).changed).toEqual([]);
  b.artifact.scene.materials[0].color='#668844';
  expect(compare(a,b).changed).toEqual([{id:'curve',fields:['material']},{id:'face',fields:['material']}]);
});

it('различает малое изменение поворота и шум миллиметровых измерений',()=>{
  const a=sample(),b=structuredClone(a);
  b.result.scene.solids![0].frame.rotation=[0,0,Math.sin(.0002),Math.cos(.0002)];
  b.artifact.readback.parts[1].thickness!+=.00095;
  expect(compare(a,b).changed).toEqual([{id:'handle',fields:['position']}]);
});

it('отвергает повторные и пропавшие идентификаторы обратного чтения',()=>{
  const a=sample(),b=structuredClone(a);
  b.artifact.readback.parts.pop();
  expect(()=>compare(a,b)).toThrow(/детал/i);
  a.result.scene.panels[1].id='face';
  expect(()=>compare(a,a)).toThrow(/детал/i);
});

it.skipIf(!hasB3dExporter)('по двум настоящим B3D различает перенос с выборкой и изменение радиуса',async()=>{
  const exporter=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
    '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));
  async function actual(scene:KernelScene):Promise<Snapshot>{
    const artifact=await makeArtifact(scene,exporter);
    return {result:{scene},artifact} as Snapshot;
  }
  const a=example(),b=example();
  b.panels[0].min[0]+=10;
  b.panels[0].max[0]+=10;
  b.panels[1].max[0]+=2;
  b.panels[1].max[2]+=2;
  b.panels[1].bend!.outerRadius+=2;
  const diff=compare(await actual(a),await actual(b));
  expect(diff.changed).toEqual([{id:'curve',fields:['geometry']},{id:'face',fields:['position']}]);
});
