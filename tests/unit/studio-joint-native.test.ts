import {expect,it} from 'vitest';
import {readTree,encodeTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {framePoint,multiplyRotation} from '../../packages/web-model/src/frames.js';
import {nativeFrame} from '../../packages/web-model/src/native-artifact.js';
import type {Frame} from '../../packages/web-model/src/spec.js';
import {exportB3dBytesForTest,hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {nativeChild,nativeValue,readNativePreviewModel,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {installStudioJoints} from '../../studio/kernel/joint-native.js';
import {joint,jointScene,teachingKit} from './studio-joint-native-fixture.js';

const test=it.skipIf(!hasB3dExporter);
const build=(options?:Parameters<typeof jointScene>[0])=>exportB3dBytesForTest(jointScene(options));
const objects=(n:NativeNode)=>nativeChild(n,'Objs')!.children;
test('сохраняет движение узла, зеркальную сторону чашки, владельцев и действительные адресаты',()=>{
  const base=build(),before=Buffer.from(base),kit=teachingKit();
  const result=installStudioJoints({base,kit,placements:[joint]});
  expect(result).toMatchObject({owners:2,axes:6});
  expect(base).toEqual(before);
  const {model,furnitureList}=readNativePreviewModel(result.b3d);
  expect(furnitureList!.children).toHaveLength(1);
  const moving=objects(model.children[0]).find(n=>nativeChild(n,'Anim'))!;
  const owners=objects(moving).filter(n=>nativeValue(n,'Type')===3001);
  expect(owners).toHaveLength(2);
  expect(owners.every(n=>result.targets.has(Number(nativeValue(n,'ID'))))).toBe(true);
  for(const entry of result.targets.values())expect(entry).toEqual(['upright','upright','cover']);
  const check=auditBoring(result.b3d);
  expect(check.matched).toBe(6);
  expect(check.holes[1]).toMatchObject({sourceId:'upright',side:'face',diameterMm:8});
  expect(check.holes[1].entry[0]).toBeCloseTo(20,5);
  expect(check.holes[1].entry[1]).toBeCloseTo(190,5);
  expect(check.holes[1].entry[2]).toBeCloseTo(273,5);
  expect(check.holes[4].entry[2]).toBeCloseTo(31,5);
  expect(check.holes[1].direction[0]).toBeCloseTo(1,5);
});

test('в примерочной сборке оставляет кромку на торце стыка и обе оси из карты без сдвига',()=>{
  const scene=jointScene();
  scene.materials.push({id:'rim',name:'Лента 0,8',color:'#227744',thickness:.8,kind:'edge',unit:'м'});
  scene.panels[1].edges=[{contourIndex:0,segmentIndex:1,materialId:'rim',thickness:.8,width:22}];
  const base=exportB3dBytesForTest(scene);
  const bytes=installStudioJoints({base,kit:teachingKit(),placements:[joint]}).b3d;
  const reference=auditBoring(installStudioJoints({base:build(),kit:teachingKit(),placements:[joint]}).b3d);
  const found=auditBoring(bytes);
  expect(found).toMatchObject({coverage:'checked',banded:2,matched:6});
  expect(found.holes.filter(h=>h.edgeBand)).toMatchObject(Array(2).fill({side:'edge',segment:1,
    sourceId:'upright',depthMm:10,diameterMm:5}));
  expect(found.holes.map(({entry,direction})=>[entry,direction])).toEqual(
    reference.holes.map(({entry,direction})=>[entry,direction]));
  expect(()=>installStudioJoints({base,kit:teachingKit(),placements:[joint,joint]})).toThrow(/Стык 2/);
});

test('выбирает противоположную пласть, пересчитывает отступы после изменения пролёта и не требует движения',()=>{
  const base=build({length:421.5,move:'neither',split:true});
  const result=installStudioJoints({base,kit:teachingKit(),placements:[{...joint,cup:'x-'}]});
  const {holes}=auditBoring(result.b3d);
  expect(holes[1].entry[0]).toBeCloseTo(36,5);
  expect(holes[1].entry[2]).toBeCloseTo(27,5);
  expect(holes[4].entry[2]).toBeCloseTo(390.5,5);
  expect(holes[1].direction[0]).toBeCloseTo(-1,5);
});

test('при перевороте доступа не сдвигает установку асимметрично расположенных штоков',()=>{
  const base=build(),kit=teachingKit();
  const original=auditBoring(installStudioJoints({base,kit,placements:[joint]}).b3d);
  const turned=auditBoring(installStudioJoints({base,kit,placements:[{...joint,cup:'x-',anchorCup:'x+'}]}).b3d);
  expect(turned.matched).toBe(6);
  for(const [i,h] of original.holes.entries()){
    const target=turned.holes[i];
    expect(target.entry[2]).toBeCloseTo(h.entry[2],8);
    if(i%3===1)expect(target.direction[0]).toBeCloseTo(-h.direction[0],8);
    else expect(target.entry[0]).toBeCloseTo(h.entry[0],8);
  }
});

test('выбирает сторону по локальной нормали у повёрнутых на 45 градусов панелей',()=>{
  const tree=readTree(build({move:'neither'}));
  const module=nativeChild(tree.document,'Model')!.children[0];
  const tilt:Frame={origin:[0,0,0],rotation:[0,Math.sin(Math.PI/8),0,Math.cos(Math.PI/8)]};
  for(const panel of objects(module)){
    const before=nativeFrame(panel);
    const after=[...framePoint(tilt,before.origin),...multiplyRotation(tilt.rotation,before.rotation)];
    nativeChild(panel,'Trans')!.children.forEach((v,i)=>{v.value=after[i];});
  }
  const base=encodeTree(tree);
  const a=installStudioJoints({base,kit:teachingKit(),placements:[{...joint,cup:'n+'}]});
  const b=installStudioJoints({base,kit:teachingKit(),placements:[{...joint,cup:'n-'}]});
  const h=auditBoring(a.b3d).holes[1],other=auditBoring(b.b3d).holes[1];
  expect(h.side).toBe('face');
  expect(Math.abs(h.direction[0])).toBeCloseTo(Math.SQRT1_2,8);
  expect(h.direction[0]).toBeCloseTo(-other.direction[0],8);
  expect(h.direction[2]).toBeCloseTo(-other.direction[2],8);
});

test('ошибка называет номер проблемного стыка без раскрытия данных комплекта',()=>{
  for(const options of [{gap:1},{gap:-1},{move:'one' as const},{thickness:17},{length:59},{length:22},{block:true}]){
    const base=build(options);
    expect(()=>installStudioJoints({base,kit:teachingKit(),placements:[joint]})).toThrow(/Стык 1/);
  }
  const base=build();
  for(const next of [joint,{...joint,face:'missing'},{...joint,scheme:'missing'},{...joint,cup:'y+' as const}]){
    expect(()=>installStudioJoints({base,kit:teachingKit(),placements:[joint,next]})).toThrow(/Стык 2/);
  }
  const kit=teachingKit();
  kit.catalog[0].record.Holes[0].Depth++;
  expect(()=>installStudioJoints({base,kit,placements:[joint]})).toThrow(/Стык 1/);
});
