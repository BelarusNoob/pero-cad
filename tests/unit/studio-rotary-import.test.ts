import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { makeArtifact } from '../../studio/kernel/artifact.js';
import { parseKernelResult } from '../../studio/kernel/runtime/result.js';
import { readTree, encodeTree } from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import { nativeChild } from '../../packages/web-model/src/native-artifact.js';
import { importB3d } from '../../packages/web-model/src/b3d-import.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { readbackB3d } from '../../studio/kernel/readback.js';

const rotationMotion={origin:[100,50,0],axis:[0,14,0],angleDegrees:-97};
const exporter = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''),
  import.meta.url,
));

function fixture() {
  const panel=(id:string,z:number,groupId?:string)=>({id,moduleId:'m',name:id,materialId:'oak',plane:'xy',groupId,
    min:[0,0,z],max:[100,100,z+18],edges:[],holes:[]});
  const model={
    name:'Тест',units:'mm',modules:[{id:'m',name:'Узел'}],materials:[{id:'oak',name:'Дуб',color:'#AB8060'}],
    explicitGroupFrames:true,panels:[panel('back',300),panel('face',0,'door')],
    groups:[{id:'base',moduleId:'m',name:'Корпус',translation:[-3,2,10]},
      {id:'door',moduleId:'m',name:'Дверца',translation:[12,3,7],parentId:'base',rotationMotion},
      {id:'trim',moduleId:'m',name:'Украшение',parentId:'door'}],
    solids:[{id:'knob',name:'Ручка',moduleId:'m',groupId:'trim',materialId:'oak',
      min:[40,40,-20],max:[60,60,0],frame:{origin:[50,50,-20],rotation:[0,0,0,1]},
      geometry:{kind:'revolution',bottomRadius:10,topRadius:10,height:20}}],
  };
  return model as unknown as Scene;
}

// Независимая запись поворота поверх имеющегося линейного узла, со смещённым началом группы.
function buildTree(){
  const scene=fixture();
  const group=scene.groups![1];
  scene.groups![1]={...group,rotationMotion:undefined,linearMotion:{origin:rotationMotion.origin,delta:rotationMotion.axis}} as typeof group;
  const tree=readTree(exportB3dBytesForTest(scene));
  const module=nativeChild(tree.document,'Model')!.children[0];
  const base=nativeChild(module,'Objs')!.children[1];
  const door=nativeChild(base,'Objs')!.children[0];
  const anim=nativeChild(door,'Anim')!;
  nativeChild(anim,'AnimType')!.value=1;
  const limit={name:'Limit',value:rotationMotion.angleDegrees,children:[]};
  tree.tags.set(limit,5);
  anim.children.push(limit);
  return {tree,anim,limit};
}

describe.skipIf(!hasB3dExporter)('Поворот группы вокруг оси',()=>{
  it('восстанавливает из записанных байтов мировую ось, угол и все детали включая ручку',()=>{
    const bytes=encodeTree(buildTree().tree);
    expect(readbackB3d(bytes,fixture())).toMatchObject({
      slides:[],rotations:[{id:'door',...rotationMotion,movingIds:['face','knob']}],
    });
  });
  it('сохраняет в браузере ось, знак угла и движение ручки с дверцей',()=>{
    const scene=importB3d(encodeTree(buildTree().tree),'Проверка');
    const door=scene.panels.find(part=>part.sourcePartId==='face')!;
    expect(scene.motions).toMatchObject([{kind:'door',label:'Дверца',tracks:[
      {type:'hinge',partIds:[door.id,scene.solids![0].id],axis:[0,1,0],pivot:[100,50,0],angleDegrees:-97}]}]);
    expect(scene.estimatedMotionIds).toBeUndefined();
  });

  it('отклоняет подмену оси, угла или состава движущейся группы',()=>{
    const bytes=exportB3dBytesForTest(fixture());
    for(const motion of [
      {...rotationMotion,axis:[0,-14,0]}, {...rotationMotion,axis:[0,1,0]},
      {...rotationMotion,origin:[90,50,0]}, {...rotationMotion,angleDegrees:97},
    ]) {
      const expected=fixture();
      Object.assign(expected.groups![1],{rotationMotion:motion});
      expect(()=>readbackB3d(bytes,expected)).toThrow(/поворота/);
    }
    const detached=fixture();
    detached.solids![0].groupId='base';
    expect(()=>readbackB3d(bytes,detached)).toThrow(/состав/);
    const both=fixture();
    Object.assign(both.groups![1],{linearMotion:{origin:[0,0,0],delta:[0,0,-200]}});
    expect(()=>readbackB3d(bytes,both)).toThrow(/движени/);
  });

  it.each(['missing','duplicate','extra','tag','zero','large','axis','hidden'])(
    'отклоняет повреждённое нативное движение %s',change=>{
      const {tree,anim,limit}=buildTree();
      if(change==='missing')anim.children.pop();
      if(change==='duplicate')anim.children.push(limit);
      if(change==='extra') {
        const shift={name:'Shift',value:1,children:[]};
        tree.tags.set(shift,5);
        anim.children.push(shift);
      }
      if(change==='tag')tree.tags.set(limit,4);
      if(change==='zero')limit.value=0;
      if(change==='large')limit.value=361;
      if(change==='axis')nativeChild(nativeChild(anim,'AxisEnd'),'y')!.value=nativeChild(nativeChild(anim,'AxisStart'),'y')!.value;
      if(change==='hidden')tree.header.children.push(anim);
      const bytes=encodeTree(tree);
      expect(()=>readbackB3d(bytes,fixture())).toThrow(/Проверка B3D/);
      expect(()=>importB3d(bytes,'Тест')).toThrow(/Проверка B3D/);
    });

  it('собирает из одной редакции независимые выдвижение и поворот вокруг наклонной оси',async()=>{
    const panel=(id:string,x:number,z:number,groupId?:string)=>({id,moduleId:'m',name:id,materialId:'oak',plane:'xy',groupId,
      min:[x,0,z],max:[x+100,100,z+18],edges:[],holes:[],contours:[[
        {type:'line',start:[0,0],end:[100,0]}, {type:'line',start:[100,0],end:[100,100]},
        {type:'line',start:[100,100],end:[0,100]}, {type:'line',start:[0,100],end:[0,0]},
      ]]});
    const angle={origin:[0,0,0],axis:[3,4,0],angleDegrees:94.5};
    const slide={origin:[200,50,0],delta:[0,0,-150]};
    const scene=parseKernelResult(Buffer.from(JSON.stringify({ok:true,scene:{
      name:'Фасады',units:'mm',modules:[{id:'m',name:'Узел'}],materials:[{id:'oak',name:'Дуб',color:'#AB8060'}],
      explicitGroupFrames:true,groups:[
        {id:'turn',name:'Дверца',moduleId:'m',rotationMotion:angle},
        {id:'box',name:'Ящик',moduleId:'m',linearMotion:slide},
      ],panels:[panel('back',0,300),panel('door-face',0,0,'turn'),panel('drawer-face',200,0,'box')],
      solids:[{id:'handle',name:'Ручка',moduleId:'m',groupId:'turn',materialId:'oak',
        min:[40,40,-20],max:[60,60,0],frame:{origin:[50,50,-20],rotation:[0,0,0,1]},
        geometry:{kind:'turned',profile:[
          {type:'line',start:[0,0],end:[10,0]}, {type:'line',start:[10,0],end:[10,20]},
          {type:'line',start:[10,20],end:[0,20]}, {type:'line',start:[0,20],end:[0,0]},
        ]}}],
    }}))).scene;
    const result=await makeArtifact(scene,exporter);
    expect(result.readback.slides).toEqual([{id:'box',...slide,movingIds:['drawer-face']}]);
    expect(result.readback.rotations).toEqual([{id:'turn',...angle,movingIds:['door-face','handle']}]);
    expect(result.scene.motions).toHaveLength(2);
    expect(result.scene.motions?.find(m=>m.kind==='door')).toMatchObject({
      base:0,label:'Дверца',tracks:[{type:'hinge',axis:[0.6,0.8,0],pivot:[0,0,0],angleDegrees:94.5}],
    });
    expect(result.scene.motions?.find(m=>m.kind==='drawer')).toMatchObject({
      base:0,label:'Ящик',tracks:[{type:'slide',offset:[0,0,-150]}],
    });
  });
});
