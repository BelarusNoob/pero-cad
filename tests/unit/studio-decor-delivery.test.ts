import {fileURLToPath} from 'node:url';
import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {nativeContour,nativeProperties,nativeValue,readNativeArtifact} from '../../packages/web-model/src/native-artifact.js';
import {getTextureAsset} from '../../packages/web-model/src/texture-library.js';
import {readEdgeColors} from '../../packages/web-model/src/b3d-edge-colors.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import {parseKernelResult,type KernelScene} from '../../studio/kernel/runtime/result.js';
import {panelSheet} from '../../studio/kernel/panel-sheet.js';

const exporter=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));
const test=it.skipIf(!hasB3dExporter);
const id='facade-egger-h1113';
const parse=(scene:unknown)=>parseKernelResult(Buffer.from(JSON.stringify({ok:true,scene}))).scene;

function sample():KernelScene{
  return {name:'Комод',units:'mm',modules:[{id:'m',name:'Секция'}],
    materials:[{id:'body',name:'Плита',color:'#AB8060'},{id:'cover',name:'Накладка',color:'#445555'},
      {id:'trim',name:'Лента белая',color:'#F4EFEB'},{id:'rim',name:'Лента тёмная',color:'#372F2C'}],
    explicitGroupFrames:true,groups:[{id:'slide',name:'Лоток',moduleId:'m',
      linearMotion:{origin:[0,0,0],delta:[0,0,-200]}}],
    panels:['face','fixed'].map((key,i)=>({
      id:key,moduleId:'m',name:'Деталь',materialId:i?'cover':'body',plane:'xy',
      min:[0,0,i*500],max:[480,300,i*500+18],edges:i?[]:[
        {segmentIndex:2,contourIndex:0,materialId:'trim',width:22,thickness:1},
        {segmentIndex:0,contourIndex:0,materialId:'rim',width:21,thickness:.8}],
      contours:[[{type:'line',start:[0,0],end:[480,0]},{type:'line',start:[480,0],end:[480,300]},
        {type:'line',start:[480,300],end:[0,300]},{type:'line',start:[0,300],end:[0,0]}]],holes:[],
      ...(i?{}:{groupId:'slide'}),
    }))};
}

it('связывает декор с карточкой и не принимает непроверенные адреса вместо образца',()=>{
  const input=sample();
  const altered=(decor:unknown)=>({...input,materials:[{...input.materials[0],decor},...input.materials.slice(1)]});
  const result=parse(altered({id,rotationDeg:-90}));
  expect(result.materials[0]).toMatchObject({name:'Egger H1113 Дуб Канзас коричневый',color:'#9E825D',
    decor:{id,rotationDeg:270,scaleMm:1000,scaleMmY:582.3}});
  expect(parse(result)).toEqual(result);
  for(const bad of [{id:'file:wood'},{id:'../sample'},{id:'facade-unknown-123'},{id,uri:'https://example.test'},
    {id,scaleMm:0},{id,scaleMmY:-1},{id,rotationDeg:'0'}])expect(()=>parse(altered(bad))).toThrow();
  for(const grain of ['x',0,true])expect(()=>parse({...input,panels:input.panels.map(p=>({...p,grain}))})).toThrow();
});

test('привязка цвета ленты к участку остаётся в отдельно открытом файле, включая выдвижной фасад',async()=>{
  const source=sample();
  const product=await deliverArtifact(source,exporter);
  const {scene}=importB3dWithNativeMeshes(product.b3d,'Повтор');
  const native=readNativeArtifact(product.b3d).get('face')!;
  const props=nativeProperties(native.node);
  // После отражения в БАЗИСе экспортёр нормализует обход. Участки 2 и 0
  // становятся 1 и 3. Проверяем положение каждого, а не только число лент.
  expect(readEdgeColors(native.node,props)).toEqual(new Map([[1,'#F4EFEB'],[3,'#372F2C']]));
  const contour=nativeContour(native.node,'Contour');
  for(const [segment,y] of [[1,300],[3,0]]){
    const edge=contour[segment];
    if(edge.type!=='line')throw new Error('Потерян прямой участок');
    expect([edge.start[1],edge.end[1]]).toEqual([y,y]);
  }
  expect(scene.materials.filter(m=>m.kind==='edge').map(m=>m.color.toUpperCase()).sort()).toEqual(['#372F2C','#F4EFEB']);
  for(const value of ['{}','null','[false]',JSON.stringify([[3,'Лента белая','#AA0102'],[1,'Лента тёмная','#112233']]),
    JSON.stringify([[1,'Лента белая','bad'],[3,'Лента тёмная','#372F2C']]),JSON.stringify([[1,'Лента белая','#F4EFEB']])]){
    expect(readEdgeColors(native.node,new Map([['PERO_EDGE_COLORS',value]]))).toBeUndefined();
  }
  expect(scene.motions).toHaveLength(1);
});

test('один декор на двух панелях сохраняет разные повороты, нативные оси и артикул в скачанном B3D',async()=>{
  const input=sample();
  const scene=parse({...input,
    materials:input.materials.map((m,i)=>i<2?{...m,decor:{id,rotationDeg:i?0:90}}:m),
    panels:input.panels.map((p,i)=>({...p,grain:i?'v':'u'}))});
  const result=await deliverArtifact(scene,exporter);
  const model=importB3dWithNativeMeshes(result.b3d,'Сборка').scene;
  expect(model.motions).toHaveLength(1);
  expect(result.glb.includes(getTextureAsset(id)!.bytes)).toBe(true);
  for(const [i,p] of scene.panels.entries()){
    const item=readNativeArtifact(result.b3d).get(p.id)!;
    expect(nativeValue(item.node,'TexDir')).toBe(i?2:1);
    expect(item.properties.get('PERO_MATERIAL_ARTICLE')).toBe('H1113');
    expect(item.properties.get('PERO_MATERIAL_MANUFACTURER')).toBe('Egger');
    expect(item.properties.get('PERO_MATERIAL_DECOR')).toBe('Дуб Канзас коричневый');
    for(const view of [result.scene,model]){
      const panel=view.panels.find(part=>part.sourcePartId===p.id)!;
      expect(view.materials.find(m=>m.id===panel.materialId)?.texture).toEqual({image:id,
        scaleMm:1000,scaleMmY:582.3,rotationDeg:i?0:90});
    }
    const card=panelSheet(result.b3d).panels.find(x=>x.sourceId===p.id);
    expect(card).toMatchObject({grain:i?'v':'u',decor:{id,rotationDeg:i?0:90,product:{article:'H1113'}}});
  }
});
