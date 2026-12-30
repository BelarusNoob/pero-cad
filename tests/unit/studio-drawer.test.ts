import {fileURLToPath} from 'node:url';
import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import type {Vec3} from '../../packages/web-model/src/spec.js';
import {inspectDrawer,type DrawerSelection} from '../../studio/agent/drawer.js';
import type {Snapshot} from '../../studio/agent/workspace.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import type {KernelScene} from '../../studio/kernel/runtime/result.js';

const exporter=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),
  import.meta.url));
const roles:DrawerSelection={leftSide:'a',rightSide:'b',bottom:'c',rear:'d',facade:'e',
  leftSupport:'f',rightSupport:'g',backSupport:'h'};
type Panel=KernelScene['panels'][number];
const board={id:'m',name:'Плита',color:'#AB8060'};
function panel(id:string,plane:Panel['plane'],min:Vec3,max:Vec3,fixed=false):Panel{
  const w=plane==='yz'?max[1]-min[1]:max[0]-min[0],h=plane==='xy'?max[1]-min[1]:max[2]-min[2];
  return {id,moduleId:'frame',materialId:board.id,name:'Деталь',plane,min,max,edges:[],holes:[],
    ...(fixed?{}:{groupId:'q'}),contours:[[
      {type:'line',start:[0,0],end:[w,0]},{type:'line',start:[w,0],end:[w,h]},
      {type:'line',start:[w,h],end:[0,h]},{type:'line',start:[0,h],end:[0,0]}]]};
}

function sceneOf(width=400):KernelScene{
  return {name:'Узел',units:'mm',modules:[{id:'frame',name:'Каркас'}],materials:[board],
    explicitGroupFrames:true,groups:[{id:'q',moduleId:'frame',name:'Блок',
      linearMotion:{origin:[0,0,0],delta:[0,0,-410]}}],
    panels:[
      panel('a','yz',[22,30,18],[34,160,458]),
      panel('b','yz',[width-23,30,18],[width-11,160,458]),
      panel('c','xz',[34,40,18],[width-23,48,446]),
      panel('d','xy',[34,40,446],[width-23,160,458]),
      panel('e','xy',[0,0,0],[width,180,18]),
      panel('f','yz',[-14,-10,18],[4,200,510],true),
      panel('g','yz',[width+2,-10,18],[width+20,200,510],true),
      panel('h','xy',[4,-10,490],[width+2,200,504],true),
    ]};
}

function fixture():Snapshot{
  const scene=sceneOf();
  const box=scene.panels.filter(p=>p.groupId);
  const parts=scene.panels.map<Snapshot['artifact']['readback']['parts'][number]>(p=>{
    const axis=p.plane==='yz'?0:p.plane==='xz'?1:2;
    return {
      id:p.id,type:1004,bounds:{min:p.min,max:p.max},thickness:p.max[axis]-p.min[axis],
      worldMatrixColumnMajor:axis===0?[0,1,0,0, 0,0,1,0, 1,0,0,0, 0,0,0,1]:
        axis===1?[1,0,0,0, 0,0,-1,0, 0,1,0,0, 0,0,0,1]:[1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1],
      cuts:[],edges:[],bend:null,turned:null,development:null,segments:[],
    };
  });
  return {id:'version',parentId:null,program:{source:'пример',params:{}},
    result:{status:'calculated',scene,info:{partCount:parts.length},
      proof:{protocol:1,runtime:'vm',image:'test',inputHash:'input',sceneHash:'scene',elapsedMs:1}},
    artifact:{
      b3d:Buffer.from('BZ85'),glb:Buffer.from('glTF'),issues:[],hashes:{b3d:'file',glb:'mesh',scene:'scene'},
      scene:{name:scene.name,modules:scene.modules,materials:[],panels:[],units:'mm',
        bounds:{min:[-14,-10,0],max:[420,200,510]}},
      readback:{profile:'10.13',verified:true,complete:true,limitations:[],parts,
        slides:[{id:'q',origin:[0,0,0],delta:[0,0,-410],movingIds:box.map(p=>p.id)}],rotations:[]},
      geometryReview:{coverage:'checked',examined:0,findings:[],notes:[],
        contacts:{coverage:'checked',examined:0,pairs:[],notes:[],unconnected:[]}},
    }};
}
it('не принимает детали другого ящика или подвижную опору за компоненты выбранной группы',()=>{
  const saved=fixture();
  const slide=saved.artifact.readback.slides[0];
  slide.movingIds=slide.movingIds.filter(id=>id!=='d');
  saved.artifact.readback.slides.push({...slide,id:'other',movingIds:['d']});
  expect(()=>inspectDrawer(saved,roles)).toThrow(/движен|групп/);
  expect(()=>inspectDrawer(saved,{...roles,rear:undefined,leftSupport:'d'})).toThrow(/неподвижн/);
  expect(()=>inspectDrawer(saved,{...roles,rear:'a'})).toThrow(/повтор/);
  expect(()=>inspectDrawer(saved,{...roles,rear:'missing'})).toThrow(/детал/);
});

it('сохраняет неполные измерения, различает отсутствие хода, косой ход и перепутанные стороны',()=>{
  const saved=fixture();
  const partial=inspectDrawer(saved,{leftSide:'a',rightSide:'b'});
  expect(partial.opening.widthMm).toBeNull();
  expect(partial.bottom).toBeNull();
  expect(partial.missingRoles).toEqual(expect.arrayContaining(['bottom','leftSupport']));
  expect(()=>inspectDrawer(saved,{...roles,leftSide:'b',rightSide:'a'})).toThrow(/слева/);
  saved.artifact.readback.slides[0].delta=[12,0,-410];
  const diagonal=inspectDrawer(saved,roles);
  expect(diagonal.slide?.alongFront).toBe(false);
  expect(diagonal.opening.widthMm).toBeNull();
  expect(diagonal.notes.join(' ')).toContain('оси');
  saved.artifact.readback.slides=[];
  const still=inspectDrawer(saved,roles);
  expect(still.slide).toBeNull();
  expect(still.notes.join(' ')).toContain('выдвижения');
});

it('отличает щель от примыкания и не считает совпадение габаритов доказательством контакта',()=>{
  const saved=fixture();
  const floor=saved.artifact.readback.parts.find(p=>p.id==='c')!;
  floor.bounds.min[2]+=5;
  const report=inspectDrawer(saved,roles);
  expect(report.joints).toContainEqual(expect.objectContaining({
    roles:['bottom','facade'],gapMm:5,areaMm2:null,status:'gap',
  }));
  expect(report.joints).toContainEqual(expect.objectContaining({
    roles:['bottom','leftSide'],gapMm:null,areaMm2:null,status:'unknown',
  }));
  expect(report.notes.join(' ')).toContain('зазор');
});

it('показывает отрицательные остатки, не выдаёт борт мимо короба за место под механизм',()=>{
  const saved=fixture();
  const [,right,,,,support]=saved.artifact.readback.parts;
  right.bounds.max[0]=407;
  support.bounds.min[1]=170;
  const report=inspectDrawer(saved,roles);
  expect(report.opening.widthMm).toBeNull();
  expect(report.opening.leftGapMm).toBeNull();
  expect(report.opening.rightGapMm).toBe(-5);
  expect(report.notes.join(' ')).toContain('пределы');
});

it('не подменяет толщину материала монтажным размером и отдельно сообщает про неполный профиль',()=>{
  const saved=fixture();
  const support=saved.artifact.readback.parts.find(p=>p.id==='f')!;
  support.worldMatrixColumnMajor=[1,0,0,0, 0,0,-1,0, 0,1,0,0, 0,0,0,1];
  support.thickness=210;
  const report=inspectDrawer(saved,roles);
  expect(report.parts.leftSupport).toMatchObject({thicknessMm:210,depthMm:492,normalToX:false});
  expect(report.parts.rightSupport).toMatchObject({thicknessMm:18,normalToX:true});
  expect(report.parts.leftSide).toMatchObject({id:'a',heightMm:130,thicknessMm:12});
  expect(report.notes.join(' ')).toContain('монтаж');
  expect(report.slide?.memberCount).toBe(5);
  expect(report.parts.front).toBeUndefined();
});

it.each([1,2])('не подменяет общую зону боковин габаритами короба по оси %i',axis=>{
  const saved=fixture();
  const [left,right]=saved.artifact.readback.parts;
  left.bounds.max[axis]=100;
  right.bounds.min[axis]=105;
  const report=inspectDrawer(saved,roles);
  expect(report.opening.commonDepthMm).toBeNull();
  expect(report.opening.commonHeightMm).toBeNull();
  expect(report.opening.widthMm).toBeNull();
  expect(report.box.depthMm).toBe(440);
  expect(report.notes.join(' ')).toContain('общей зоны');
});

it.skipIf(!hasB3dExporter)('по B3D различает левый и правый зазоры, измеряет дно, ход и стыки, пересчитывает после расширения',async()=>{
  for(const width of [400,500]){
    const scene=sceneOf(width);
    const artifact=await deliverArtifact(scene,exporter);
    const snapshot:Snapshot={id:'version',parentId:null,program:{source:'пример',params:{}},artifact,
      result:{status:'calculated',scene,info:{partCount:8},proof:{protocol:1,runtime:'vm',image:'test',
        inputHash:'input',sceneHash:'scene',elapsedMs:1}}};
    const report=inspectDrawer(snapshot,roles);
    expect(report).toMatchObject({
      box:{widthMm:width-33,depthMm:440,heightMm:130,innerWidthMm:width-57},
      opening:{widthMm:width-2,leftGapMm:18,rightGapMm:13,rearGapMm:32},
      slide:{id:'q',travelMm:410},
      bottom:{thicknessMm:8,riseFromLeftMm:10,riseFromRightMm:10},
      assembly:{runnerVerified:false,drillingVerified:false},
    });
    expect(report.joints).toContainEqual(expect.objectContaining({
      roles:['bottom','leftSide'],areaMm2:expect.closeTo(3424,1),gapMm:0,
    }));
  }
},15000);
