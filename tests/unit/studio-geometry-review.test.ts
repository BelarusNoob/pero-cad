import {fileURLToPath} from 'node:url';
import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {rectangle,transformPath} from '../../packages/web-model/src/contours.js';
import {makeGlb} from '../../packages/web-model/src/glb.js';
import type {Scene,ScenePanel} from '../../packages/web-model/src/spec.js';
import {deliverArtifact,downloadFile} from '../../studio/kernel/delivery.js';
import {reviewGeometry} from '../../studio/kernel/geometry-review.js';
import type {KernelScene} from '../../studio/kernel/runtime/result.js';

const exporter=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));

function source(x:number):KernelScene{
  return {
    name:'Проверка стыка',units:'mm',modules:[{id:'m',name:'Узел'}],
    materials:[{id:'oak',name:'Дуб',color:'#AB8060'}],
    panels:[0,x].map((left,i)=>({
      id:i?'gamma':'alpha',moduleId:'m',name:'Плита',plane:'xy',materialId:'oak',
      min:[left,0,0],max:[left+100,80,18],holes:[],edges:[],
      contours:[[
        {type:'line',start:[0,0],end:[100,0]},{type:'line',start:[100,0],end:[100,80]},
        {type:'line',start:[100,80],end:[0,80]},{type:'line',start:[0,80],end:[0,0]},
      ]],
    })),
  };
}

it.skipIf(!hasB3dExporter)('передаёт в проверку B3D площадь вертикального стыка без ложного наложения',async()=>{
  const artifact=await deliverArtifact(source(100),exporter);
  expect(artifact.geometryReview).toMatchObject({findings:[],contacts:{
    coverage:'checked',unconnected:[],
    pairs:[{axis:'x',areaMm2:expect.closeTo(1440,1),gapMm:expect.closeTo(0,3)}],
  }});
});

it.skipIf(!hasB3dExporter)('сохраняет эскиз с пересечением и адресует обе детали по идентификаторам программы',async()=>{
  const result=await deliverArtifact(source(80),exporter);
  expect(result.geometryReview).toMatchObject({
    coverage:'checked',examined:1,notes:[],
    findings:[{kind:'overlap',partIds:['alpha','gamma'],volumeMm3:expect.closeTo(28800,1)}],
  });
  expect(result.b3d.length).toBeGreaterThan(0);
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(result.b3d,'Узел');
  expect(scene.panels.find(p=>p.sourcePartId==='alpha')!.min[0]).toBe(80);
  expect(reviewGeometry(scene,makeGlb(scene,undefined,nativeMeshes))).toEqual(result.geometryReview);
  const {geometryReview:_,...artifact}=result;
  const earlier={id:'a',parentId:null,program:{source:'пример',params:{}},artifact,
    result:{scene:source(80),status:'calculated' as const,proof:{protocol:1,runtime:'vm' as const,image:'test',
      inputHash:'in',sceneHash:'out',elapsedMs:1},info:{partCount:2}}};
  expect(await downloadFile(earlier,'экспортёр не требуется')).toEqual(result.b3d);
});

function panel(id:string,x=0):ScenePanel{
  return {id:'b3d-'+id,sourcePartId:id,moduleId:'m',name:'Одинаковое имя',materialId:'oak',
    role:'loose',plane:'xy',min:[x,0,0],max:[x+100,100,18],edges:[],holes:[]};
}

function assembly(...panels:ScenePanel[]):Scene{
  return {name:'Сборка',units:'mm',modules:[{id:'m',name:'Модуль'}],bounds:{min:[0,0,0],max:[300,100,18]},
    materials:[{id:'oak',name:'Плита',kind:'board',color:'#AB8060',thickness:18,unit:'м²'}],panels};
}

it('отличает дубликаты от стыков и размещения внутри проёма',()=>{
  const copy=assembly(panel('A'),panel('B'),panel('C',100));
  const r=reviewGeometry(copy,makeGlb(copy));
  expect(r.coverage).toBe('checked');
  expect(r.findings).toEqual([{kind:'duplicate',partIds:['A','B'],volumeMm3:expect.closeTo(180000,1)}]);
  const frame=panel('Рамка');
  frame.contours=[rectangle(100,100),transformPath(rectangle(30,30),([x,y])=>[x+35,y+35])];
  const insert=panel('Вставка');
  insert.min=[40,40,0];insert.max=[60,60,18];
  const scene=assembly(frame,insert);
  expect(reviewGeometry(scene,makeGlb(scene))).toMatchObject({coverage:'checked',examined:1,findings:[],notes:[]});
});

it('не записывает посадку крепежа в дефекты корпуса',()=>{
  const scene=assembly(panel('A'),{...panel('B',95),role:'fastener'});
  const result=reviewGeometry(scene,makeGlb(scene));
  expect(result).toMatchObject({coverage:'partial',examined:1,findings:[]});
  expect(result.notes.join(' ')).toMatch(/посадк/);
});

it.each([undefined,'','  ','A'])('не присваивает находку произвольной детали при некорректном sourcePartId %s',id=>{
  const scene=assembly(panel('A'),panel('B',50));
  const glb=makeGlb(scene);
  scene.panels[1].sourcePartId=id;
  const result=reviewGeometry(scene,glb);
  expect(result).toMatchObject({coverage:'partial',findings:[]});
  expect(result.notes).toHaveLength(1);
});

it('возвращает только измеренные пары и раскрывает неполное покрытие больших сборок',()=>{
  const scene=assembly(...Array.from({length:25},(_,i)=>panel(String(i))));
  const result=reviewGeometry(scene,makeGlb(scene));
  expect(result.coverage).toBe('partial');
  expect(result.notes.join(' ')).toMatch(/предел/);
  expect(result.examined).toBeGreaterThan(0);
  expect(result.examined).toBeLessThan(25*24/2);
  expect(result.findings).toHaveLength(result.examined);
});

it('не выдаёт сбой чтения сетки за отсутствие пересечений',()=>{
  const scene=assembly(panel('A'),panel('B'));
  expect(reviewGeometry(scene,Buffer.alloc(10))).toMatchObject({coverage:'unavailable',findings:[],examined:0});
  const glb=makeGlb(scene);
  scene.importWarnings=[{partId:'b3d-B',code:'UNSUPPORTED_B3D_MACHINING',count:1}];
  expect(reviewGeometry(scene,glb)).toMatchObject({coverage:'partial',findings:[]});
});
