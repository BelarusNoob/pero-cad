import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {readTree,encodeTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {nativeChild,nativeValue,nativeProperties,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {installStudioRunners} from '../../studio/kernel/runner-native.js';
import {studioRunnerFixture} from './studio-runner-native-fixture.js';

const test=it.skipIf(!hasB3dExporter);
test('читает один файл с двумя механизмами и двигает промежуточную ступень на её собственную величину',()=>{
  const {b3d,stages}=installStudioRunners(studioRunnerFixture());
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Узел');
  expect(scene.panels).toHaveLength(4);
  expect(nativeMeshes).toHaveLength(36);
  expect(scene.estimatedMotionIds).toBeUndefined();
  expect(scene.motions).toHaveLength(2);
  for(const s of stages){
    const paths=scene.motions!.find(m=>m.id==='import-motion-b3d-'+s.drawerGroupId)!.tracks;
    expect(paths.map(t=>t.type==='slide'&&[t.offset,t.partIds.length])).toEqual([[[0,0,-240],13],[[0,0,-125],2]]);
    expect(paths[1].partIds).toEqual(s.middleIds.map(i=>'b3d-'+i));
    expect(paths.flatMap(t=>t.partIds)).not.toContain('b3d-'+s.fixedIds[0]);
  }
});

test('оставляет независимый выдавленный декор в нативном файле вместе с направляющими',()=>{
  const input=studioRunnerFixture(false,true);
  const original=importB3dWithNativeMeshes(input.base,'До').scene.solids;
  expect(original).toHaveLength(1);
  const {b3d}=installStudioRunners(input);
  const {scene}=importB3dWithNativeMeshes(b3d,'После');
  expect(scene.solids).toEqual(original);
  expect(scene.motions).toHaveLength(2);
});

test('не переносит неподвижную половину в другой модуль или на другую высоту',()=>{
  const {b3d}=installStudioRunners(studioRunnerFixture(true));
  for(const kind of ['host','height','fastId']){
    const tree=readTree(b3d);
    const modules=nativeChild(tree.document,'Model')!.children;
    const [a,b]=modules.map(n=>nativeChild(n,'Objs')!.children);
    const root=a.at(-1)!;
    if(kind==='host'){
      const second=b.pop()!;
      b.push(a.pop()!);
      a.push(second);
    }
    if(kind==='height')nativeChild(nativeChild(root,'Trans'),'Y')!.value=500;
    if(kind==='fastId'){
      const list=(n:NativeNode)=>nativeChild(nativeChild(n,'Objs')!.children[0],'Objs')!.children;
      const axis=(n:NativeNode)=>nativeChild(list(n).find(o=>nativeValue(o,'Type')===3001),'FastID')!;
      axis(root).value=axis(b.at(-1)!).value;
    }
    expect(()=>importB3dWithNativeMeshes(encodeTree(tree),'Узел'),kind).toThrow();
  }
});

test('не засчитывает подмену типа, привязки, оси, дублирование ID или неподтверждённое движение',()=>{
  const {b3d}=installStudioRunners(studioRunnerFixture());
  for(const change of ['missing','role','movement','id','type','axis','article','unknown']){
    const tree=readTree(b3d);
    const all:NativeNode[]=[];
    const visit=(node:NativeNode)=>{all.push(node);node.children.forEach(visit);};
    visit(tree.document);
    const part=(type:number)=>all.find(n=>nativeValue(n,'Type')===type)!;
    const middle=all.find(n=>n.name==='Obj'&&nativeProperties(n).get('PERO_RUNNER_STAGE')==='middle')!;
    const child=(n:NativeNode,k:string)=>nativeChild(n,k)!;
    if(change==='missing')child(middle,'Objs').children.pop();
    if(change==='role'||change==='article')child(child(child(middle,'Params'),'User').children[change==='role'?0:2],'Value').value='unknown';
    if(change==='movement')child(child(child(middle,'Anim'),'AxisEnd'),'z').value=-350;
    if(change==='axis')child(part(3001),'FastID').value=90000;
    if(change==='type')child(part(10000),'Type').value=4002;
    if(change==='id')child(part(10000),'ID').value=101;
    if(change==='unknown')child(part(10000),'Params').children.push(child(part(10000),'Name'));
    expect(()=>importB3dWithNativeMeshes(encodeTree(tree),'Узел'),change).toThrow();
  }
});
