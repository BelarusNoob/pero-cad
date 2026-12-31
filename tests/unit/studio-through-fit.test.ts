import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {rectangle} from '../../packages/web-model/src/contours.js';
import {nativeValue,readNativePreviewModel} from '../../packages/web-model/src/native-artifact.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import type {HardwareDefinition} from '../../studio/library/hardware-catalog.js';
import type {KernelScene} from '../../studio/kernel/runtime/result.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {installHardware} from '../../studio/kernel/hardware-native.js';
import {adaptThrough,ThroughFitError} from '../../studio/kernel/through-fit.js';
import {throughDefinition,throughProfile} from './studio-through-fixture.js';
import {exporter} from './studio-mount-fixture.js';

function owners(d:HardwareDefinition){
  return d.parts.flatMap(p=>p.type===3001&&p.record.Holes.length?[p]:[]);
}

it('сохраняет исходное представление байт в байт и не игнорирует явный выбор на номинале',()=>{
  for(const mode of ['separate','body'] as const){
    const definition=throughDefinition(mode),profile=throughProfile(mode);
    const raw=JSON.stringify(definition);
    expect(JSON.stringify(adaptThrough(definition,profile,18))).toBe('{"definition":'+raw+'}');
    expect(()=>adaptThrough(definition,profile,18,'m4-20')).toThrow(/исходн.*выбор/iu);
    expect(JSON.stringify(definition)).toBe(raw);
  }
});

it('на другой толщине меняет только сквозные каналы и обе подписи неподобранного крепежа в копии',()=>{
  for(const count of [1,2] as const){
    const original=throughDefinition('separate',count),profile=throughProfile('separate');
    const before=structuredClone(original);
    for(const thicknessMm of [16,19,20,22,23.5]){
      const {definition:d,catalogParts,through}=adaptThrough(original,profile,thicknessMm);
      expect(through).toEqual({referenceMm:18,thicknessMm,diameterMm:5,status:'unselected'});
      expect(d.fit).toEqual({thicknessMm});
      expect(owners(d)).toHaveLength(count);
      const neutral=owners(d)[0].record.Name;
      expect(neutral).toMatch(/отверстие.*5 мм.*винт не выбран/iu);
      expect(catalogParts).toContainEqual({name:neutral,axes:1,count,mesh:false});
      expect(catalogParts?.filter(r=>r.mesh)).toHaveLength(1);
      const expected=structuredClone(before);
      expected.fit={thicknessMm};
      for(const p of owners(expected)){
        p.record.Holes[0].Depth=thicknessMm;
        p.record.MinZ=p.record.Holes[0].Z-thicknessMm;
        p.record.Name=neutral;p.name=neutral;
      }
      expect(d).toEqual(expected);
      expect(original).toEqual(before);
    }
  }
});

it('сохраняет запись корпуса с его собственными осями и не добавляет вымышленный винт',()=>{
  const original=throughDefinition('body'),profile=throughProfile('body');
  const copy=structuredClone(original);
  const a=adaptThrough(original,profile,16);
  expect(a.through).toEqual({referenceMm:18,thicknessMm:16,diameterMm:5,status:'unselected'});
  expect(a.catalogParts).toBeUndefined();
  copy.fit={thicknessMm:16};
  const [part]=owners(copy);
  expect(part.record.Holes).toHaveLength(2);
  for(const h of part.record.Holes)h.Depth=16;
  part.record.MinZ=-16;
  expect(a.definition).toEqual(copy);
  expect(()=>adaptThrough(original,profile,16,'m4-20')).toThrow(ThroughFitError);
});

it('выдаёт только явно названный вариант с прежним расчётным выступом и помечает его как предложение',()=>{
  const source=throughDefinition(),profile=throughProfile();
  for(const [t,length] of [[16,20],[20,24],[21,25]]){
    const id='m4-'+length;
    const variant=profile.screw!.variants.find(v=>v.id===id)!;
    expect(variant).toBeDefined();
    const out=adaptThrough(source,profile,t,id);
    expect(out.through).toEqual({referenceMm:18,thicknessMm:t,diameterMm:5,status:'proposed',
      variantId:id,name:variant.name,lengthMm:length,projectionMm:4});
    for(const p of owners(out.definition)){
      expect(p.record.Name).toContain(variant.name);
      expect(p.record.Name).toMatch(/предлож/iu);
      expect(p.name).toBe(p.record.Name);
      expect(p.record.Holes[0].Depth).toBe(t);
    }
    expect(out.catalogParts?.find(r=>!r.mesh)?.name).toBe(owners(out.definition)[0].record.Name);
    expect(adaptThrough(source,profile,t).through?.status).toBe('unselected');
  }
  expect(()=>adaptThrough(source,profile,19,'m4-24')).toThrow(/5 мм.*4 мм/u);
  expect(()=>adaptThrough(source,profile,22,'m4-20')).toThrow(/-2 мм.*4 мм/u);
  for(const id of ['','not-a-variant'])expect(()=>adaptThrough(source,profile,16,id)).toThrow(ThroughFitError);
});

it('отклоняет чужую схему, глухой канал, неверный вход и повреждённую ссылку, также до подбора номинала',()=>{
  const profile=throughProfile();
  for(const change of [
    (d:HardwareDefinition)=>{owners(d)[0].record.Holes[0].DrillMode=2;},
    (d:HardwareDefinition)=>{owners(d)[0].record.Holes[0].Depth=17;},
    (d:HardwareDefinition)=>{owners(d)[0].record.Holes[0].Radius=2.1;},
    (d:HardwareDefinition)=>{owners(d)[0].origin[2]=.5;},
    (d:HardwareDefinition)=>{owners(d)[0].rotation=[0,1,0,0];},
    (d:HardwareDefinition)=>{owners(d)[0].record.MinZ=-19;},
    (d:HardwareDefinition)=>{owners(d)[0].targets=['rear'];},
    (d:HardwareDefinition)=>{d.parts=[];},
  ]){
    const d=throughDefinition();change(d);
    for(const t of [16,18])expect(()=>adaptThrough(d,profile,t)).toThrow(ThroughFitError);
  }
  for(const t of [0,-5,Infinity,NaN])expect(()=>adaptThrough(throughDefinition(),profile,t)).toThrow(ThroughFitError);
  expect(()=>adaptThrough(throughDefinition('body'),profile,16)).toThrow(ThroughFitError);
  const tooShort=structuredClone(profile);
  tooShort.screw!.lengthMm=18;
  for(const t of [16,18])expect(()=>adaptThrough(throughDefinition(),tooShort,t)).toThrow(ThroughFitError);
  const wrong=structuredClone(profile);
  wrong.screw!.variants.push(wrong.screw!.variants[0]);
  expect(()=>adaptThrough(throughDefinition(),wrong,16,'m4-20')).toThrow(ThroughFitError);
});

it.skipIf(!hasB3dExporter)('не склеивает каналы разных толщин или назначений по одному имени в едином B3D',async()=>{
  const source=throughDefinition(),profile=throughProfile();
  const inputs:[number,string?][]=[[18],[16],[16,'m4-20'],[22],[16]];
  const scene:KernelScene={name:'Контрольный ряд',units:'mm',modules:[{id:'m',name:'Ряд'}],
    materials:[{id:'b',name:'Плита',color:'#87663C'}],panels:inputs.map(([t],i)=>({
      id:'p'+i,plane:'xy',name:'Плита',moduleId:'m',materialId:'b',min:[0,100*i,0],max:[300,100*i+96,t],
      edges:[],holes:[],contours:[rectangle(300,96)]}))};
  const artifact=await deliverArtifact(scene,exporter);
  const result=inputs.map(([t,id])=>adaptThrough(source,profile,t,id));
  const {b3d}=installHardware(artifact.b3d,result.map(({definition},i)=>({
    definition,bindings:{host:'p'+i},anchors:{surface:{origin:[150,100*i+48,0],rotation:[0,1,0,0]}}})));
  const audit=auditBoring(b3d);
  expect(audit).toMatchObject({coverage:'checked',matched:10,through:10});
  const read=importB3dWithNativeMeshes(b3d,'Проверка');
  expect(read.nativeMeshes).toHaveLength(5);
  expect(read.scene.panels).toEqual(importB3dWithNativeMeshes(artifact.b3d,'Основа').scene.panels);
  const list=readNativePreviewModel(b3d).furnitureList!;
  const keys=inputs.map(([t],i)=>{
    const rows=audit.holes.filter(h=>h.sourceId==='p'+i);
    expect(rows).toHaveLength(2);
    expect(rows.map(h=>h.depthMm)).toEqual([t,t]);
    const key=rows[0].fastId;
    expect(rows[1].fastId).toBe(key);
    const record=list.children.find(c=>nativeValue(c,'FastID')===key)!;
    expect(nativeValue(record,'Name')).toBe(owners(result[i].definition)[0].record.Name);
    expect(nativeValue(record,'ParamOffset')).toBe(owners(source)[0].record.ParamOffset);
    return key;
  });
  expect(new Set(keys).size).toBe(4);
  expect(keys[1]).toBe(keys[4]);
});
