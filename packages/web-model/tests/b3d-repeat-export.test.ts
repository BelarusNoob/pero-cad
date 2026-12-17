import {expect,it} from 'vitest';
import {importB3d} from '../src/b3d-import.js';
import {webSpecSchema} from '../src/spec.js';
import {compileScene} from '../src/scene.js';
import {plannerFurnitureScene} from '../src/planner-export.js';
import {applySceneEdits} from '../src/scene-edits.js';
import {verifyB3dParts} from '../src/verify-b3d.js';
import {exportB3dBytesForTest,hasB3dExporter} from './b3d-test-helper.js';

it.skipIf(!hasB3dExporter)('сохраняет позиции, исходный материал и расчётный ход ящиков после импорта, правки и повторного экспорта',()=>{
  const scene=compileScene(webSpecSchema.parse({name:'Два ящика',version:1,
    modules:[{id:'m',name:'Тумба',width:700,height:510,depth:480,drawers:2,
      frontHandle:{length:110,centers:96,projection:28,barDiameter:9,postDiameter:8}}]}));
  scene.panels[0].sourcePartNumber='Б-014';
  scene.solids!.find(p=>p.id.endsWith('/bar'))!.sourcePartNumber='Р-8';
  const original=exportB3dBytesForTest(scene);
  verifyB3dParts(original,scene);
  const loaded=importB3d(original,'Копия');
  expect(loaded.estimatedMotionIds).toHaveLength(2);
  const panel=loaded.panels.find(p=>p.sourcePartNumber==='Б-014')!;
  const revised=applySceneEdits(loaded,[{action:'setAppearance',target:{kind:'part',id:panel.id},color:'#4f895d'}]);
  const exported=plannerFurnitureScene(revised);
  const output=exportB3dBytesForTest(exported);
  verifyB3dParts(output,exported);
  const reopened=importB3d(output,'Повторный импорт');
  const same=reopened.panels.find(p=>p.sourcePartNumber==='Б-014')!;
  const expectedName=revised.materials.find(m=>m.id===revised.panels.find(p=>p.id===panel.id)!.materialId)!.name;
  expect(reopened.materials.find(m=>m.id===same.materialId)).toMatchObject({
    name:expectedName,sourceMaterialId:scene.panels[0].materialId,color:'#4f895d',
  });
  const twice=importB3d(exportB3dBytesForTest(plannerFurnitureScene(reopened)),'Второй цикл');
  const repeated=twice.panels.find(p=>p.sourcePartNumber==='Б-014')!;
  expect(twice.materials.find(m=>m.id===repeated.materialId)?.name).toBe(expectedName);
  expect(twice.estimatedMotionIds).toHaveLength(2);
  expect(reopened.solids?.some(p=>p.sourcePartNumber==='Р-8')).toBe(true);
  expect(reopened.panels).toHaveLength(scene.panels.length);
  expect(reopened.motions?.map(m=>m.tracks.map(t=>t.partIds.length)))
    .toEqual(loaded.motions?.map(m=>m.tracks.map(t=>t.partIds.length)));
  expect(reopened.estimatedMotionIds).toHaveLength(2);
});
