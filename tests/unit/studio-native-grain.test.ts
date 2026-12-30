import {describe,expect,it} from 'vitest';
import {encodeTree,readTree,type AssemblyTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {importB3d} from '../../packages/web-model/src/b3d-import.js';
import {nativeChild,nativeProperties,nativeValue,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import type {Scene,ScenePanel} from '../../packages/web-model/src/spec.js';
import {exportB3dBytesForTest,hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {setNativeGrain} from '../../studio/kernel/native-grain.js';

function source(moving:boolean) {
  const panel=(id:string,z:number):ScenePanel=>({
    id,name:id,moduleId:'m',materialId:'oak',plane:'xy',role:'loose',
    min:[0,0,z],max:[400,800,z+18],edges:[],holes:[],
  });
  const groups=moving?[{id:'g',name:'Ящик',moduleId:'m',linearMotion:{origin:[20,40,0],delta:[0,0,-320]}}]:[];
  const scene:Scene={
    name:'Направление рисунка',units:'mm',bounds:{min:[0,0,-20],max:[400,800,400]},
    modules:[{id:'m',name:'Тумба'}],
    groups,
    materials:[{id:'oak',name:'Дуб',color:'#AB8950',kind:'board',unit:'м²',thickness:18}],
    panels:[{...panel('front',0),groupId:moving?'g':undefined,sourcePartId:'source/front'},
      panel('back',382),panel('untouched',100)],
    solids:[{id:'knob',name:'Ручка',moduleId:'m',groupId:moving?'g':undefined,materialId:'oak',
      min:[90,40,-20],max:[110,60,0],frame:{origin:[100,50,-20],rotation:[0,0,0,1]},
      geometry:{kind:'revolution',bottomRadius:10,topRadius:10,height:20}}],
  };
  return exportB3dBytesForTest(scene);
}

function panel(tree:AssemblyTree,id:string){
  function all(n:NativeNode):NativeNode[]{
    return [n,...(nativeChild(n,'Objs')?.children??[]).flatMap(all)];
  }
  return nativeChild(tree.document,'Model')!.children.flatMap(all)
    .find(n=>nativeProperties(n).get('PERO_PANEL_ID')===id)!;
}

describe.skipIf(!hasB3dExporter)('Ориентация рисунка на плоской панели БАЗИСа 10.13',()=>{
  it.each([false,true])('записывает только выбранные локальные направления, движение %s',moving=>{
    const bytes=source(moving);
    const before=Buffer.from(bytes);
    const original=readTree(bytes);
    expect(setNativeGrain(bytes,new Map()).equals(bytes)).toBe(true);
    const result=setNativeGrain(bytes,new Map([['source/front','u'],['back','v']]));
    expect(bytes.equals(before)).toBe(true);
    const tree=readTree(result);
    const front=panel(tree,'front'),back=panel(tree,'back');
    expect(nativeProperties(front).get('PERO_ORIGIN_PART_ID')).toBe('source/front');
    expect(front.children.slice(-4).map(c=>c.name)).toEqual(['Thick','TexDir','TexAngle','Contour']);
    expect(back.children.slice(-3).map(c=>c.name)).toEqual(['Thick','TexDir','Contour']);
    for (const [n,dir] of [[front,1],[back,2]] as const) {
      expect(nativeValue(n,'TexDir')).toBe(dir);
      expect(tree.tags.get(nativeChild(n,'TexDir')!)).toBe(3);
    }
    // Угол и отсутствие второго поля сверены по повторному сохранению в БАЗИСе.
    expect(nativeValue(front,'TexAngle')).toBe(1.5707963705062866);
    expect(tree.tags.get(nativeChild(front,'TexAngle')!)).toBe(5);
    expect(nativeChild(back,'TexAngle')).toBeUndefined();
    const scene=importB3d(result,'Проверка');
    expect(scene.panels).toHaveLength(3);
    if(moving)expect(scene.motions).toMatchObject([{kind:'drawer',tracks:[{offset:[0,0,-320]}]}]);
    for(const n of [front,back])n.children=n.children.filter(c=>c.name!=='TexDir'&&c.name!=='TexAngle');
    expect(encodeTree(tree).equals(encodeTree(original))).toBe(true);
  });

  it('обновляет выбранную панель и исключает потерянные, двойные и неподходящие назначения',()=>{
    const bytes=source(false);
    const first=setNativeGrain(bytes,new Map([['front','u'],['back','u']]));
    const second=readTree(setNativeGrain(first,new Map([['front','v']])));
    expect(nativeValue(panel(second,'front'),'TexDir')).toBe(2);
    expect(nativeChild(panel(second,'front'),'TexAngle')).toBeUndefined();
    expect(nativeValue(panel(second,'back'),'TexDir')).toBe(1);
    for(const id of ['absent','knob','source/front']){
      expect(()=>setNativeGrain(bytes,new Map([['front','u'],[id,'v']]))).toThrow();
    }
    const tree=readTree(bytes);
    const front=panel(tree,'front');
    const bent={name:'Bent',value:false,children:[]};
    tree.tags.set(bent,2);
    front.children.splice(front.children.length-1,0,bent);
    expect(()=>setNativeGrain(encodeTree(tree),new Map([['front','u']]))).toThrow();
  });

  it('принимает только подтверждённые тип, угол и порядок полей в подвижной сборке',()=>{
    const bytes=source(true);
    for(const variant of ['native','directionTag','angleTag','angle','absent','other','reversed','duplicate','extra']){
      const tree=readTree(bytes),n=panel(tree,'front');
      const dir={name:'TexDir',value:variant==='other'?3:variant==='extra'?2:1,children:[]};
      const angle={name:'TexAngle',value:variant==='angle'?0:1.5707963705062866,children:[]};
      tree.tags.set(dir,variant==='directionTag'?4:3);
      tree.tags.set(angle,variant==='angleTag'?4:5);
      const fields=variant==='absent'?[dir]:variant==='reversed'?[angle,dir]:
        variant==='duplicate'?[dir,dir,angle]:[dir,angle];
      n.children.splice(n.children.length-1,0,...fields);
      const raw=encodeTree(tree);
      if(variant==='native')expect(importB3d(raw,'Проверка').motions).toHaveLength(1);
      else expect(()=>importB3d(raw,'Проверка'),variant).toThrow(/Проверка B3D/u);
    }
  });
});
