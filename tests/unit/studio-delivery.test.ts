import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect,it } from 'vitest';
import { hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { importB3dWithNativeMeshes } from '../../packages/web-model/src/b3d-import.js';
import { makeArtifact } from '../../studio/kernel/artifact.js';
import {readTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {nativeChild,nativeValue,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import { deliverArtifact, downloadFile } from '../../studio/kernel/delivery.js';
import type { KernelScene } from '../../studio/kernel/runtime/result.js';
import { Workspace } from '../../studio/agent/workspace.js';

const exporter=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));
function sample():KernelScene{
  return {
    name:'Асимметричная сборка',units:'mm',modules:[{id:'m',name:'Тест'}],
    materials:[{id:'board',name:'Дуб',color:'#AB8060'}],
    explicitGroupFrames:true,groups:[
      {id:'hinge',moduleId:'m',name:'Левая',rotationMotion:{origin:[15,5,0],axis:[0,1,0],angleDegrees:90}}],
    panels:[{id:'back',moduleId:'m',name:'Спинка',plane:'xy',materialId:'board',min:[15,5,300],max:[815,455,318],
      contours:[outline(800,450)],edges:[],holes:[]},
      {id:'door',moduleId:'m',name:'Дверь',groupId:'hinge',plane:'xy',materialId:'board',min:[15,5,0],max:[315,455,18],
        contours:[outline(300,450)],edges:[],holes:[]}],
  };
}
function outline(w:number,h:number):NonNullable<KernelScene['panels'][number]['contours']>[0]{
  return [{type:'line',start:[0,0],end:[w,0]},{type:'line',start:[w,0],end:[w,h]},
    {type:'line',start:[w,h],end:[0,h]},{type:'line',start:[0,h],end:[0,0]}];
}

it.skipIf(!hasB3dExporter)('записывает чистое вращение без автоматического сдвига БАЗИСа в обе проекции',async()=>{
  for(const record of [await makeArtifact(sample(),exporter),await deliverArtifact(sample(),exporter)]){
    const {document,tags}=readTree(record.b3d);
    const rotations:NativeNode[]=[];
    const visit=(n:NativeNode)=>{
      if(n.name==='Anim'&&nativeValue(n,'AnimType')===1)rotations.push(n);
      n.children.forEach(visit);
    };
    visit(document);
    expect(rotations).toHaveLength(1);
    const shift=nativeChild(rotations[0],'Shift');
    expect(shift?.value).toBe(0);
    expect(tags.get(shift!)).toBe(5);
    expect(record.hashes.b3d).toBe(createHash('sha256').update(record.b3d).digest('hex'));
  }
});

it.skipIf(!hasB3dExporter)('в БАЗИСе вид слева соответствует большему X, а в программе сохраняется меньший X',async()=>{
  const model=sample();
  const original=await makeArtifact(model,exporter);
  const output=await deliverArtifact(model,exporter);
  expect(output.glb.equals(original.glb)).toBe(true);
  expect(output.b3d.equals(original.b3d)).toBe(false);
  expect(output.hashes.b3d).toBe(createHash('sha256').update(output.b3d).digest('hex'));
  const {scene}=importB3dWithNativeMeshes(output.b3d,model.name);
  const door=scene.panels.find(p=>p.sourcePartId==='door')!;
  expect(door.min[0]).toBeCloseTo(515,6);
  expect(door.max[0]).toBeCloseTo(815,6);
  expect(output.readback.parts.find(p=>p.id==='door')?.bounds.min[0]).toBeCloseTo(15,6);
  const track=scene.motions![0].tracks[0];
  if(track.type!=='hinge')throw Error('Пропало вращение');
  expect(track.pivot[0]).toBeCloseTo(815,6);
  expect(track.angleDegrees*Math.sign(track.axis[1])).toBe(-90);
  expect(model).toEqual(sample());
});

it.skipIf(!hasB3dExporter)('новые редакции сразу отдают файл для нативной системы координат',async()=>{
  const model=sample();
  const workspace=new Workspace(async()=>({status:'calculated',scene:model,info:{partCount:2},
    proof:{protocol:1,runtime:'vm',image:'test',inputHash:'test',sceneHash:'test',elapsedMs:1}}),exporter);
  const snapshot=await workspace.build({source:'пример'});
  const {scene}=importB3dWithNativeMeshes(snapshot.artifact.b3d,model.name);
  expect(scene.panels.find(p=>p.sourcePartId==='door')!.max[0]).toBeCloseTo(815,6);
  expect(workspace.measure(['door']).parts[0].bounds.max[0]).toBeCloseTo(315,6);
  const served=await downloadFile(snapshot,'no-exporter-needed');
  expect(served.equals(snapshot.artifact.b3d)).toBe(true);
  served.fill(0);
  expect(snapshot.artifact.b3d[0]).not.toBe(0);
  const legacy={...snapshot,artifact:await makeArtifact(model,exporter)};
  const original=Buffer.from(legacy.artifact.b3d);
  expect((await downloadFile(legacy,exporter)).equals(snapshot.artifact.b3d)).toBe(true);
  expect(legacy.artifact.b3d.equals(original)).toBe(true);
  legacy.artifact.b3d[0]=0;
  await expect(downloadFile(legacy,exporter)).rejects.toThrow(/изменён/);
});
