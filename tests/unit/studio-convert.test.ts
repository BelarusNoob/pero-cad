import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import * as processAdapter from '../../apps/api/src/web/cad-import-process.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { convertFile } from '../../studio/server/convert.js';

const skp = process.env.BAZIS_SKP_IMPORTER ?? fileURLToPath(new URL(
  '../../crates/skp-import/target/release/pero-skp-import' + (process.platform==='win32'?'.exe':''),
  import.meta.url,
));
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
afterEach(()=>{ vi.restoreAllMocks(); });

it.skipIf(!hasB3dExporter)('из отдельного процесса возвращает целиком две проверенные группы B3D и их исходные оси', async()=>{
  const board=(id:string,x:number,groupId:string)=>({
    id,moduleId:'m',name:id,plane:'xy' as const,min:[x,10,7],max:[x+180,310,25],materialId:'oak',edges:[],holes:[],groupId,
  });
  const scene={
    name:'Дверца и ящик',units:'mm',modules:[{id:'m',name:'Секция'}],
    materials:[{id:'oak',name:'Дуб',color:'#AB8060'}],explicitGroupFrames:true,
    panels:[board('door',30,'swing'),board('drawer',300,'slide')],
    groups:[{id:'swing',name:'Дверца',moduleId:'m',rotationMotion:{origin:[30,10,7],axis:[0,1,0],angleDegrees:90}},
      {id:'slide',name:'Ящик',moduleId:'m',linearMotion:{origin:[310,10,7],delta:[0,0,-200]}}],
  };
  const bytes=exportB3dBytesForTest(scene as unknown as Scene);
  const a=await convertFile(bytes,'b3d','Фасады.b3d');
  expect(a).toMatchObject({sourceFormat:'b3d',referenceView:{flipDepth:true},sha256:digest(bytes),b3d:''});
  expect(a.panelBounds).toEqual({min:[30,10,7],max:[480,310,25]});
  expect(Buffer.from(a.glb,'base64').subarray(0,4).toString()).toBe('glTF');
  expect(a.parts).toHaveLength(2);
  const door=a.parts.find(p=>p.sourceId==='door')!;
  expect(door.min[0]).toBeCloseTo(30);
  expect(door.material).toBe('Дуб');
  expect(a.motions).toHaveLength(2);
  expect(a.motions.find(m=>m.kind==='door')).toMatchObject({
    tracks:[{type:'hinge',partIds:[door.id],axis:[0,1,0],pivot:[30,10,7],angleDegrees:90}],
  });
  expect(a.motions.find(m=>m.kind==='drawer')).toMatchObject({
    tracks:[{type:'slide',partIds:[a.parts.find(p=>p.sourceId==='drawer')!.id],offset:[0,0,-200]}],
  });
},20_000);

it.skipIf(!existsSync(skp))('открывает контрольный файл SketchUp через CLI с сохранением габаритов и ракурса',async()=>{
  const bytes=readFileSync(new URL('../../crates/skp-import/tests/fixtures/ocl-board-2017.skp',import.meta.url));
  const result=await convertFile(bytes,'skp','Проверка.skp',skp);
  expect(result).toMatchObject({sourceFormat:'skp',referenceView:{flipDepth:false},sha256:digest(bytes),b3d:'',motions:[]});
  expect(result.parts.length).toBeGreaterThan(0);
  expect(result).not.toHaveProperty('panelBounds');
  expect(result.bounds.max.some((v,i)=>v>result.bounds.min[i])).toBe(true);
  expect(Buffer.from(result.glb,'base64').subarray(0,4).toString()).toBe('glTF');
},20_000);

function preview():Scene{
  return {
    units:'mm',name:'Импорт',modules:[{id:'m',name:'Копия'}],
    materials:[{id:'metal',kind:'metal',name:'Сталь',unit:'шт',thickness:0,color:'#4D4D4D'}],
    panels:[],bounds:{min:[0,0,0],max:[18,128,100]},
    previewParts:[{id:'p',moduleId:'m',name:'Направляющая',materialId:'metal',role:'component',appearanceEditable:false,
      min:[0,0,0],max:[18,128,100]}],
    unresolvedB3dFasteners:2, unresolvedB3dBendThickness:1, unresolvedB3dSectionFill:1, unresolvedB3dSweepBodies:1,
    importWarnings:[{partId:'p',code:'UNSUPPORTED_B3D_MACHINING',count:3},{partId:'p',code:'UNSUPPORTED_B3D_EDGE_TREATMENTS',count:4}],
    motions:[{id:'slide',label:'Выдвижение',kind:'drawer',base:1,tracks:[{type:'slide',partIds:['p'],offset:[0,0,-70]}]}],
    estimatedMotionIds:['slide'],
  };
}
it('передаёт габарит плит B3D с фасадом отдельно от общей глубины с ручкой',async()=>{
  const scene=preview();
  delete scene.unresolvedB3dBendThickness;
  scene.bounds={min:[-30,10,-42.25],max:[470,310,504]};
  scene.panels=[
    {id:'front',moduleId:'m',name:'Фасад',materialId:'metal',plane:'xy',role:'front',edges:[],holes:[],
      min:[-30,15,-16],max:[470,305,2]},
    {id:'wall',moduleId:'m',name:'Боковина',materialId:'metal',plane:'yz',role:'loose',edges:[],holes:[],
      min:[-29,10,4],max:[-11,310,504]},
  ];
  scene.previewParts![0]={...scene.previewParts![0],name:'Ручка',min:[110,110,-42.25],max:[150,130,-16]};
  const mock=vi.fn<processAdapter.CadImportConvert>(async()=>({scene,glb:Buffer.from('glTF')}));
  vi.spyOn(processAdapter,'createCadImportConverter').mockReturnValue(mock);
  const read=(format:'b3d'|'skp')=>convertFile(Buffer.from('sample'),format,'Узел');
  const model=await read('b3d');
  expect(model.bounds).toEqual(scene.bounds);
  expect(model.panelBounds).toEqual({min:[-30,10,-16],max:[470,310,504]});
  expect(await read('skp')).not.toHaveProperty('panelBounds');
  scene.unresolvedB3dBendThickness=1;
  expect(await read('b3d')).not.toHaveProperty('panelBounds');
});

it('отмечает приблизительный цвет только у соответствующей детали на экране',async()=>{
  const scene=preview();
  scene.materials.push({...scene.materials[0],id:'dark',name:'Чёрный матовый',color:'#1E1E1E',appearanceEstimate:true});
  scene.previewParts!.push({...scene.previewParts![0],id:'second',name:'Ручка',materialId:'dark'});
  const mock=vi.fn<processAdapter.CadImportConvert>(async()=>({scene,glb:Buffer.from('glTF')}));
  vi.spyOn(processAdapter,'createCadImportConverter').mockReturnValue(mock);
  const a=await convertFile(Buffer.from('sample'),'b3d','Узел.b3d');
  expect(a.parts[1]).toMatchObject({name:'Ручка',material:'Чёрный матовый',color:'#1E1E1E',appearanceEstimate:true});
  expect(a.parts[0].appearanceEstimate).toBeUndefined();
  expect(a.issues.join(' ')).toContain('Часть материалов показана приблизительно.');
});

it('показывает компоненты просмотра и предупреждает о неполноте без подмены оценочного движения точным',async()=>{
  const mock=vi.fn<processAdapter.CadImportConvert>(async()=>({scene:preview(),glb:Buffer.from('glTF')}));
  vi.spyOn(processAdapter,'createCadImportConverter').mockReturnValue(mock);
  const a=await convertFile(Buffer.from('sample'),'b3d','private-folder/Узел.b3d');
  expect(a).not.toHaveProperty('panelBounds');
  expect(a.title).not.toContain('private-folder');
  expect(mock.mock.calls[0][0].sourceName).not.toContain('private-folder');
  expect(a.parts[0]).toMatchObject({id:'p',sourceId:'p',name:'Направляющая',material:'Сталь'});
  expect(a.motions[0]).toMatchObject({id:'slide',base:1,tracks:[{partIds:['p']}]});
  const report=a.issues.join('\n');
  for(const marker of [/креп[её]ж/iu,/кром/iu,/обработ/iu,/гнут/iu,/приблиз|оценоч|предполож/iu])expect(report).toMatch(marker);
});
it('ограничивает ошибки адаптера безопасным текстом без путей и диагностики внешнего процесса',async()=>{
  const message='private-folder/confidential';
  const converter=vi.fn<processAdapter.CadImportConvert>().mockResolvedValueOnce({error:message}).mockRejectedValueOnce(new Error(message));
  vi.spyOn(processAdapter,'createCadImportConverter').mockReturnValue(converter);
  await expect(convertFile(Buffer.from('broken'),'b3d','файл.b3d')).rejects.toThrow(/^((?!private-folder).)*B3D((?!private-folder).)*$/);
  await expect(convertFile(Buffer.from('broken'),'skp','файл.skp')).rejects.toThrow(/^((?!private-folder).)*SKP((?!private-folder).)*$/);
});
it('не отправляет пустой пакет и не возвращает пустой холст для одних вспомогательных точек',async()=>{
  const mock=vi.fn<processAdapter.CadImportConvert>(async()=>({scene:{...preview(),previewParts:[],motions:[]},glb:Buffer.from('glTF')}));
  vi.spyOn(processAdapter,'createCadImportConverter').mockReturnValue(mock);
  await expect(convertFile(Buffer.alloc(0),'b3d','пусто')).rejects.toThrow();
  expect(mock).not.toHaveBeenCalled();
  await expect(convertFile(Buffer.from('sample'),'skp','точки')).rejects.toThrow(/детал|геометр/iu);
});
