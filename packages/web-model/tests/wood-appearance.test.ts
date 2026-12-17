import {it,expect} from 'vitest';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {compileScene} from '../src/scene.js';
import {webSpecSchema} from '../src/spec.js';
import {readGlbArtifact} from '../src/glb-artifact.js';
import {makeGlb} from '../src/glb.js';
import {verifyGlbParts} from '../src/verify-glb.js';
import {getTextureAsset} from '../src/texture-library.js';
import {applySceneEdits} from '../src/scene-edits.js';
import {importB3d} from '../src/b3d-import.js';
import {plannerFurnitureScene} from '../src/planner-export.js';
import {exportB3dBytesForTest,hasB3dExporter} from './b3d-test-helper.js';

const spec=webSpecSchema.parse({name:'Деталь',version:1,panels:[
  {id:'p',name:'Плита',materialId:'worktop-wood-finish-sketch',role:'countertop',plane:'xz',uSize:820,vSize:510,thickness:29}]});
const scene=compileScene(spec);
const linear=(n:number)=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4;
const pbr=(s:typeof scene)=>{
 const doc=readGlbArtifact(makeGlb(s)).doc;
 return doc.materials[s.materials.findIndex(m=>m.id===s.panels[0].materialId)].pbrMetallicRoughness!;
};
it('в GLB цвет тонированной древесины измеряется по реальной текстуре, а не только по метаданным',async()=>{
  const image=await sharp(getTextureAsset('oak-veneer')!.bytes).removeAlpha().toColourspace('srgb').raw().toBuffer();
  const totals=[0,0,0];image.forEach((v,i)=>{totals[i%3]+=linear(v/255)});
  for(const s of [scene,applySceneEdits(scene,[{action:'setAppearance',target:{kind:'part',id:'p/panel'},color:'#392a21'}])]){
    const material=s.materials.find(m=>m.id===s.panels[0].materialId)!;
    const rendered=pbr(s);
    verifyGlbParts(makeGlb(s),s);
    expect(rendered.baseColorTexture).toBeDefined();
    for(let i=0;i<3;i++){
      const expected=linear(parseInt(material.color.substring(i*2+1,i*2+3),16)/255);
      expect(totals[i]*3/image.length*rendered.baseColorFactor![i]).toBeCloseTo(expected,5);
    }
  }
});
it.skipIf(!hasB3dExporter)('сохраняет тонировку при импорте своего B3D',()=>{
 const next=importB3d(exportB3dBytesForTest(scene),'Импорт');
 expect(pbr(next).baseColorFactor).toEqual(pbr(scene).baseColorFactor);
 expect(pbr(next).baseColorFactor![0]).toBeLessThan(1);
});
it('не меняет обычную текстуру натурального дуба',()=>{
 const item=compileScene(webSpecSchema.parse({...spec,panels:[{...spec.panels[0],materialId:'board-oak'}]}));
 expect(pbr(item).baseColorFactor).toEqual([1,1,1,1]);
});

it('не засчитывает чистый белый цвет, недостижимый затемнением существующей текстуры',()=>{
  const white=applySceneEdits(scene,[{action:'setAppearance',target:{kind:'part',id:'p/panel'},color:'#ffffff'}]);
  expect(()=>makeGlb(white)).toThrow(/светлее|светлую|тонировк/iu);
});

it('высветляет шпон до заданной светлой тонировки, не меняя соседнюю плиту',async()=>{
  const source=compileScene(webSpecSchema.parse({...spec,panels:[
    {...spec.panels[0],materialId:'board-oak'},{...spec.panels[0],x:950,id:'second',materialId:'board-oak'}]}));
  const next=applySceneEdits(source,[{action:'setAppearance',target:{kind:'part',id:'p/panel'},
    color:'#eedddd',texture:{image:'oak-veneer',rotationDeg:45,scaleMm:300}}]);
  const bytes=makeGlb(next),{doc,start}=readGlbArtifact(bytes);
  verifyGlbParts(bytes,next);
  expect(doc.images).toHaveLength(2);
  const index=doc.materials.findIndex(m=>m.extras?.materialId===next.panels[0].materialId);
  const material=doc.materials[index].pbrMetallicRoughness!;
  const image=doc.images![doc.textures![material.baseColorTexture!.index].source];
  const view=doc.bufferViews[image.bufferView],offset=start+(view.byteOffset??0);
  const pixels=await sharp(bytes.subarray(offset,offset+view.byteLength)).removeAlpha().toColourspace('srgb').raw().toBuffer();
  const totals=[0,0,0];pixels.forEach((v,i)=>{totals[i%3]+=linear(v/255)});
  [238,221,221].forEach((value,i)=>expect(material.baseColorFactor![i]*totals[i]*3/pixels.length).toBeCloseTo(linear(value/255),5));
  expect(doc.materials.find(m=>m.extras?.materialId==='board-oak')!.pbrMetallicRoughness!.baseColorFactor).toEqual([1,1,1,1]);
});

it('при повороте текстуры без изменения цвета сохраняет исходную яркость',()=>{
  const source=compileScene(webSpecSchema.parse({...spec,panels:[{...spec.panels[0],materialId:'board-oak-pale-18'}]}));
  const next=applySceneEdits(source,[{action:'setAppearance',target:{kind:'part',id:'p/panel'},
    texture:{image:'pale-oak-grain',rotationDeg:90,scaleMm:730}}]);
  expect(pbr(next).baseColorFactor).toEqual(pbr(source).baseColorFactor);
});

it('не меняет фактический рисунок светлой детали при тонировке соседней',()=>{
  const raw=compileScene(webSpecSchema.parse({...spec,panels:[
    {...spec.panels[0],materialId:'board-oak'},{...spec.panels[0],x:950,id:'second',materialId:'board-oak'}]}));
  const tint=(source:typeof raw,id:string,color:string)=>applySceneEdits(source,[{action:'setAppearance',
    target:{kind:'part',id:id+'/panel'},color,texture:{image:'oak-veneer',scaleMm:300}}]);
  function appearance(s:typeof raw){
    const bytes=makeGlb(s),{doc,start}=readGlbArtifact(bytes);
    const m=doc.materials.find(entry=>entry.extras?.materialId===s.panels[0].materialId)!.pbrMetallicRoughness!;
    const image=doc.images![doc.textures![m.baseColorTexture!.index].source];
    const view=doc.bufferViews[image.bufferView],offset=start+(view.byteOffset??0);
    return {factors:m.baseColorFactor,bytes:createHash('sha256').update(bytes.subarray(offset,offset+view.byteLength)).digest('hex')};
  }
  const first=tint(raw,'p','#d9cdbb');
  const next=tint(first,'second','#faf4f5');
  expect(appearance(next)).toEqual(appearance(first));
});

it.skipIf(!hasB3dExporter)('сохраняет явную тонировку светлого шпона даже без исходного материала в повторной сцене',async()=>{
  const source=compileScene(webSpecSchema.parse({...spec,panels:[{...spec.panels[0],materialId:'board-oak-pale-18'}]}));
  const next=applySceneEdits(source,[{action:'setAppearance',target:{kind:'part',id:'p/panel'},color:'#432e22'}]);
  const reloaded=importB3d(exportB3dBytesForTest(next),'Окрашенная плита');
  const image=await sharp(getTextureAsset('pale-oak-grain')!.bytes).removeAlpha().toColourspace('srgb').raw().toBuffer();
  const totals=[0,0,0];image.forEach((v,i)=>{totals[i%3]+=linear(v/255)});
  const opened=importB3d(exportB3dBytesForTest(source),'Исходный шпон');
  const tinted=applySceneEdits(opened,[{action:'setAppearance',target:{kind:'part',id:opened.panels[0].id},color:'#432e22'}]);
  const afterEdit=importB3d(exportB3dBytesForTest(plannerFurnitureScene(tinted)),'Правка после импорта');
  for(const s of [next,reloaded,tinted,afterEdit]){
    const factors=pbr(s).baseColorFactor!;
    [0x43,0x2e,0x22].forEach((value,i)=>expect(factors[i]*totals[i]*3/image.length).toBeCloseTo(linear(value/255),5));
  }
});
