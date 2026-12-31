import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import type {B3dViewMesh} from '../../packages/web-model/src/b3d-view-mesh.js';
import {rectangle,transformPath} from '../../packages/web-model/src/contours.js';
import {makeGlb} from '../../packages/web-model/src/glb.js';
import type {Motion,Scene,ScenePanel,Vec3} from '../../packages/web-model/src/spec.js';
import {reviewHardwareMotion,type HardwareMotionMount} from '../../studio/kernel/hardware-motion.js';
import {blockFaces,hardwareMotionSample} from './studio-hardware-motion-fixture.js';

function plate(id:string,min:Vec3,max:Vec3):ScenePanel {
  return {id,name:'Деталь',sourcePartId:'source:'+id,min,max,moduleId:'m',materialId:'b',
    role:'loose',plane:'xy',holes:[],edges:[]};
}
function slide(id:string,offset:Vec3):Motion{
  return {id:'move:'+id,label:'Выдвижение',kind:'drawer',base:0,tracks:[{type:'slide',partIds:[id],offset}]};
}
function block(id:string,min:Vec3,max:Vec3,open=false){
  const faces=blockFaces([0,0,0],max.map((v,k)=>v-min[k]) as Vec3);
  if(open)faces.splice(0,2);
  const positions=Float32Array.from(faces.flat(2),n=>n/1000);
  const mesh:B3dViewMesh={id,frame:{origin:min,rotation:[0,0,0,1]},edges:new Float32Array(),
    primitives:[{positions,normals:new Float32Array(positions.length),uv:new Float32Array(positions.length/3*2),
      name:'Узел',materialId:'b'}]};
  return {mesh,part:{id,min,max,moduleId:'m',materialId:'b',name:'Деталь',role:'component' as const,appearanceEditable:false}};
}
function setup(bodies:ReturnType<typeof block>[],panels:ScenePanel[],motions:Motion[]){
  const scene:Scene={name:'Контроль',units:'mm',modules:[{id:'m',name:'Узел'}],panels,motions,
    materials:[{id:'b',kind:'board',name:'Материал',unit:'м²',thickness:18,color:'#345678'}],
    previewParts:bodies.map(b=>b.part),bounds:{min:[-1200,-1200,-1200],max:[1200,1200,1200]}};
  const meshes=bodies.map(b=>b.mesh),glb=makeGlb(scene,undefined,meshes);
  return {scene,meshes,glb,review:(mounts?:HardwareMotionMount[])=>reviewHardwareMotion(scene,glb,meshes,mounts)};
}

it.skipIf(!hasB3dExporter)('в записанном B3D препятствие задевает только ручку между концами поворота',async()=>{
  for(const clear of [false,true]){
    const {b3d}=await hardwareMotionSample(clear);
    const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Проверка');
    const door=scene.panels.find(p=>p.sourcePartId==='door')!,post=scene.panels.find(p=>p.sourcePartId==='obstacle')!;
    const mesh=nativeMeshes[0].id;
    const r=reviewHardwareMotion(scene,makeGlb(scene,undefined,nativeMeshes),nativeMeshes,
      [{id:'knob',meshIds:[mesh],panelIds:[door.id]}]);
    expect(r.coverage).not.toBe('unavailable');
    expect(r.motions[0].id).toBe(scene.motions![0].id);
    if(clear){expect(r.findings).toEqual([]);continue;}
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({kind:'travel',partIds:[mesh,post.id],intersection:'volume',motionId:r.motions[0].id});
    expect(r.findings[0].fraction).toBeGreaterThan(.25);
    expect(r.findings[0].fraction).toBeLessThan(.75);
    expect(r.findings[0].volumeMm3).toBeGreaterThan(0);
    expect(r.parts).toContainEqual(expect.objectContaining({kind:'panel',sourceId:'obstacle',id:post.id}));
  }
});

it('находит тонкую перегородку между позами по фактической разности ходов двух сеток',()=>{
  const move=slide('a',[0,0,1000]);
  move.tracks.push({type:'slide',partIds:['b'],offset:[0,0,500]});
  const fixture=setup([block('a',[0,0,0],[4,4,1]),block('b',[0,0,212],[4,4,213])],[],[move]);
  const r=fixture.review([{id:'A',meshIds:['a'],panelIds:[]},{id:'B',meshIds:['b'],panelIds:[]}]);
  expect(r.findings).toHaveLength(1);
  expect(r.findings[0]).toMatchObject({kind:'travel',intersection:'volume',partIds:['a','b']});
  expect(r.findings[0].fraction).toBeCloseTo(.424,2);
  expect(r.tested).toBeGreaterThan(0);
  expect(r.examined).toBe(1);
  expect(r.unverified).toBe(0);
  const internal=fixture.review([{id:'both',meshIds:['a','b'],panelIds:[]}]);
  expect(internal.findings.map(f=>f.kind)).toEqual(['mechanism']);
});

it('различает закреплённую посадку, чужое начальное пересечение и повторное вхождение в материал',()=>{
  const frame=plate('frame',[0,0,0],[100,100,18]);
  frame.contours=[rectangle(100,100),transformPath(rectangle(50,60),([x,y])=>[x+20,y+20])];
  const move=slide('pin',[100,0,0]);
  const fixture=setup([block('pin',[10,35,3],[15,45,13])],[frame],[move]);
  const own=[{id:'pin',meshIds:['pin'],panelIds:['frame']}];
  const r=fixture.review(own);
  expect(r.findings.map(f=>f.kind)).toEqual(['closed','travel']);
  expect(r.findings[1].fraction).toBeGreaterThan(.54);
  expect(r.findings[1].fraction).toBeLessThan(.9);
  move.tracks[0].partIds.push('frame');
  expect(fixture.review(own).findings.map(f=>f.kind)).toEqual(['seat']);
  expect(fixture.review([{id:'other',meshIds:['pin'],panelIds:[]}]).findings.map(f=>f.kind)).toEqual(['closed']);
});

it('сохраняет поперечное пересечение открытой оболочки без выдуманного объёма или гарантии отсутствия помехи',()=>{
  const mesh=block('a',[0,0,0],[20,20,20],true);
  const r=setup([mesh],[plate('b',[6,5,50],[30,15,54])],[slide('a',[0,0,100])]).review();
  expect(r.coverage).toBe('partial');
  expect(r.unverified).toBe(1);
  expect(r.findings).toHaveLength(1);
  expect(r.findings[0]).toMatchObject({kind:'travel',intersection:'crossing'});
  expect(r.findings[0].volumeMm3).toBeUndefined();
  const inside=setup([mesh],[plate('b',[6,5,2],[8,7,5])],[]).review();
  expect(inside).toMatchObject({coverage:'partial',unverified:1,findings:[]});
});

it('не сближает по одному габариту через реальный вырез и не считает касание помехой',()=>{
  const frame=plate('frame',[0,0,60],[100,100,78]);
  frame.contours=[rectangle(100,100),transformPath(rectangle(30,30),([x,y])=>[x+20,y+20])];
  const r=setup([block('pin',[28,28,0],[38,38,5])],[frame,plate('stop',[38,0,80],[50,60,98])],
    [slide('pin',[0,0,150])]).review();
  expect(r.findings).toEqual([]);
  expect(r.tested).toBeGreaterThan(0);
  expect(r.unverified).toBe(0);
});

it('открывает всех предшественников, учитывает сохранённую открытую позу и не приписывает чужой контакт месту установки',()=>{
  const m=slide('a',[0,0,100]),p=slide('p',[100,0,0]),q=slide('q',[100,0,0]),b=slide('b',[100,0,0]);
  m.requiresOpen=[q.id];q.requiresOpen=[p.id];b.base=1;
  const r=setup([block('a',[0,0,0],[20,20,5])],[plate('p',[0,0,20],[20,20,25]),plate('q',[0,0,40],[20,20,45]),
    plate('b',[100,0,60],[120,20,65])],[m,p,q,b]).review([{id:'unit',meshIds:['a'],panelIds:['b']}]);
  expect(r.findings.map(f=>f.partIds)).toEqual([['a','b']]);
  expect(r.findings[0]).toMatchObject({kind:'travel',motionId:m.id});
  expect([...r.motions[0].requiresOpen].sort()).toEqual([p.id,q.id].sort());
});

it('не подтверждает результат при потере сетки, повреждении GLB, дублирующей привязке и цикле',()=>{
  const m=slide('a',[0,0,100]);
  const {scene,meshes,glb,review}=setup([block('a',[0,0,0],[20,20,5])],[plate('b',[0,0,30],[20,20,35])],[m]);
  expect(reviewHardwareMotion(scene,Buffer.alloc(10),meshes).coverage).toBe('unavailable');
  expect(reviewHardwareMotion(scene,glb,[]).coverage).toBe('unavailable');
  expect(review([{id:'one',meshIds:['a'],panelIds:[]},{id:'two',meshIds:['a'],panelIds:[]}]).coverage).toBe('unavailable');
  m.requiresOpen=[m.id];
  expect(review().coverage).toBe('unavailable');
  m.requiresOpen=[];
  meshes[0].frame.origin=[0,0,60];
  expect(review().coverage).toBe('unavailable');
});

it('отличает посадку подвижного плеча в свою выборку от выхода за стенку канала при открывании',()=>{
  const move=slide('arm',[20,0,0]);
  const fixture=setup([block('arm',[47,47,12],[53,53,22])],[plate('door',[0,0,0],[100,100,18])],[move]);
  const channel={panelId:'door',entry:[50,50,18] as Vec3,direction:[0,0,-1] as Vec3,diameterMm:10,depthMm:7};
  const kit={id:'link',meshIds:['arm'],panelIds:['door'],channels:[channel]};
  const r=fixture.review([kit]);
  expect(r.findings.map(f=>f.kind)).toEqual(['seat','travel']);
  expect(r.findings[0].beforeDrilling).toBeUndefined();
  expect(r.findings[1].beforeDrilling).toBe(true);
  expect(r.notes.join(' ')).toContain('до вычета сверлений');
  expect(r.findings[1].fraction).toBeGreaterThan(.04);
  expect(r.findings[1].fraction).toBeLessThan(.2);
  // Слишком мелкое отверстие и сверление другой установки не оправдывают контакт.
  expect(fixture.review([{...kit,channels:[{...channel,depthMm:4}]}]).findings[0].kind).toBe('closed');
  expect(fixture.review([{...kit,channels:[]},{id:'other',meshIds:[],panelIds:['door'],channels:[channel]}])
    .findings[0].kind).toBe('closed');
  move.tracks[0]={type:'slide',partIds:['arm'],offset:[0,0,20]};
  expect(fixture.review([kit]).findings.map(f=>f.kind)).toEqual(['seat']);
});

it('видит пересечение одиночной плоской грани с плитой, сохраняя неполноту оболочки',()=>{
  const sheet=block('a',[0,0,0],[20,20,0]);
  const face=sheet.mesh.primitives[0];
  face.positions=face.positions.slice(0,9);
  face.normals=face.normals.slice(0,9);
  face.uv=face.uv.slice(0,6);
  const review=setup([sheet],[plate('b',[5,9,40],[14,20,55])],[slide('a',[0,0,100])]).review();
  expect(review).toMatchObject({coverage:'partial',unverified:1});
  expect(review.findings[0]).toMatchObject({kind:'travel',intersection:'crossing'});
});

it('не отказывает в проверке ста одной двери из-за числа ветвей',()=>{
  const panels=Array.from({length:101},(_,i)=>plate('d'+i,[i*100,0,0],[i*100+80,90,18]));
  const moves=panels.map((p,i):Motion=>({id:'m'+i,label:'Дверь',kind:'door',base:0,
    tracks:[{type:'hinge',partIds:[p.id],pivot:[i*100,0,0],axis:[0,1,0],angleDegrees:90}]}));
  const review=setup([block('limit',[38,20,-42],[46,30,-32])],panels,moves).review();
  expect(review.motions).toHaveLength(101);
  expect(review.findings[0]).toMatchObject({motionId:'m0',partIds:['limit','d0'],kind:'travel'});
});

it('при ограничении вычислений на тысячах препятствий сохраняет измеренные помехи и понятную причину',()=>{
  // Как в каталоге, экземпляры ссылаются на одну и ту же исходную сетку.
  const source=block('post',[0,0,50],[30,30,66]);
  const posts=Array.from({length:4100},(_,i)=>({mesh:{...source.mesh,id:'p'+i},part:{...source.part,id:'p'+i}}));
  const review=setup([block('pin',[5,5,0],[15,15,12]),...posts,block('second',[205,5,0],[215,15,12])],
    [plate('isolated',[200,0,50],[230,30,66])],[slide('pin',[0,0,120]),slide('second',[0,0,120])]).review();
  expect(review.coverage).toBe('partial');
  expect(review.notes.join(' ')).toContain('предел');
  expect(review.findings[0]).toMatchObject({partIds:['pin','p0'],kind:'travel',intersection:'volume'});
  expect(review.findings.length).toBeLessThan(posts.length);
  expect(review.findings).toContainEqual(expect.objectContaining({partIds:['second','isolated'],kind:'travel'}));
  expect(review.motions[1].tested).toBeGreaterThan(0);
},15_000);

it('проверяет подвижную часть против профиля с полной компенсацией хода в той же ветви B3D',()=>{
  const move=slide('a',[0,0,100]);
  move.tracks.push({type:'slide',partIds:['fixed'],offset:[0,0,0]});
  const fixture=setup([block('a',[0,0,0],[4,4,4]),block('fixed',[0,0,50],[4,4,54])],[],[move]);
  const r=fixture.review([{id:'A',meshIds:['a','fixed'],panelIds:[]}]);
  expect(r.findings).toHaveLength(1);
  expect(r.findings[0]).toMatchObject({kind:'mechanism',motionId:'move:a',intersection:'volume'});
  expect(r.findings[0].fraction).toBeCloseTo(.5,1);
  move.tracks[0]={type:'slide',partIds:['a'],offset:[0,0,0]};
  expect(fixture.review().coverage).toBe('unavailable');
});
