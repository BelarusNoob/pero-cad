import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { estimateScene, type RateSnapshot } from '../src/estimate.js';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { declaredCatalogStock, normalizeDeclaredArticles } from '../src/fast-stock.js';
import { makeGlb } from '../src/glb.js';
import { readCaseworkTopologyFeedback } from '../src/casework-feedback.js';
import { caseworkTopologyRaster } from '../src/fast-appearance-topology.js';
import { applyScopedCaseworkTopology } from '../src/casework-topology-edit.js';
import { mergeCaseworkEdit, summarizeCaseworkEdit } from '../src/casework-edit-scope.js';
import type { SourceNote } from '../src/reference-context.js';
import { compileScene } from '../src/scene.js';
import { material } from '../src/spec.js';
import { storageOrder } from '../src/storage-order.js';

const faceStock = 'front-eterno-symphony-etw01', carcassStock = 'board-wood-light-preview-16',
  nicheStock = 'board-beige-matte-preview-16';
const originalRow = 'Фасад: МДФ Eterno Symphony ЕТ\\ ОТ, ЛДСП с древесным декором';
const card: SourceNote = { image: 2, role: 'specification', subject:'Шкаф', layout:[], measured:[],
  requirements:['Корпус: ЛДСП с древесным декором', originalRow], needsOriginal:false, transcribed:true };
const brief = 'Шкаф 1000 × 1900 × 500 мм.';
const base: FastPerception = {
  visualImage:1, sources:[{ image:1, role:'appearance' },{ image:2, role:'specification' }],
  blocks:[{ id:'case', kind:'cabinet', bbox:[90,80,890,930], faces:[
    { kind:'door', bbox:[90,80,473,930], finish:'МДФ Eterno Symphony, бежевый матовый' },
    { kind:'door', bbox:[473,80,890,280] },
    { kind:'open', bbox:[473,280,890,650] },
    { kind:'fixed', bbox:[473,650,890,715], finish:'ЛДСП с древесным декором' },
    { kind:'fixed', bbox:[473,715,890,780], finish:'ЛДСП светлое дерево' },
    { kind:'fixed', bbox:[473,780,890,845], finish:'ЛДСП светлое дерево' },
    { kind:'open', bbox:[473,845,890,930] },
  ] }],
  accessories:[{ id:'niche-light', parentId:'case', kind:'light', bbox:[650,388,725,485] }],
};

function surfaceImage(woodInNiche = false, bandsHaveGrain = true, joints = false) {
  const width = 750, height = 1000, channels = 3;
  const data = Buffer.alloc(width * height * channels);
  for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
    const at = 3 * (y * width + x), right = x / width > .473 && x / width < .89;
    const inNiche = right && y>=280 && y<650;
    const wood = right && y>=650 && y<845 && bandsHaveGrain || inNiche && woodInNiche;
    const seam = joints && right && [650,715,780,845].some(joint=>Math.abs(y-joint)<=1);
    const color = seam ? [58,45,30] : wood ? [199,172,142] : inNiche ? [157,143,130] : [204,193,179];
    const variation = wood ? Math.sin(y * .79 + x * .014) * 16 + Math.cos(x * 1.7 - y * .3) * 7 : (y % 100) * .04;
    for (const [channel, intensity] of color.entries()) data[at + channel] = intensity + variation;
  }
  return sharp(data,{raw:{width,height,channels}}).png().toBuffer();
}

describe('раздельные фактуры по технической карточке и общему виду', () => {
  it('восстанавливает подтверждённый артикул по названию и сходным знакам OCR', () => {
    expect(normalizeDeclaredArticles(originalRow)).toBe('Фасад: МДФ Eterno Symphony ETW01, ЛДСП с древесным декором');
    expect(declaredCatalogStock('МДФ IDM Eterno Symphony ЕТWО1')).toBe(faceStock);
    expect(storageOrder(brief,[card])).toMatchObject({ boardMaterial:carcassStock,
      frontMaterial:faceStock, facadeAlternatives:[carcassStock] });
    for (const wrong of ['МДФ Eterno Symphony ETW05', 'МДФ Eterno Symphony ETW01 и ETW05', 'ЛДСП ETW01',
      'МДФ Eterno Symphony ETW01 25 мм']) {
      expect(declaredCatalogStock(wrong)).toBeUndefined();
      expect(normalizeDeclaredArticles(wrong)).toBe(wrong);
    }
  });

  it('сохраняет материал трёх неподвижных полос, отделку ниши и кромки в сцене и GLB', async () => {
    const refined = await refineFacadeLayout(base, await surfaceImage(), [], [card], brief);
    expect(refined.finishes?.wall).toBe(nicheStock);
    const {spec} = compileFastCasework({layout:refined,brief,notes:[card],views:[]});
    const scene = compileScene(spec);
    const doors = scene.panels.filter(panel => panel.role==='front');
    expect(doors.length).toBeGreaterThan(1);
    expect(doors.every(panel=>panel.materialId===faceStock &&
      panel.edges.some(edge=>edge.materialId==='edge-beige-matte-preview'))).toBe(true);
    const orientations = new Map(scene.materials.map(stock=>[stock.id,stock]));
    const band = scene.panels.filter(panel=>panel.role==='fixed-fascia' && orientations.get(panel.materialId)?.baseMaterialId===carcassStock);
    expect(band).toHaveLength(3);
    expect(band.every(panel=>orientations.get(panel.materialId)?.texture?.rotationDeg===90)).toBe(true);
    expect(band.every(panel=>panel.edges.some(edge=>edge.materialId==='edge-wood-light-preview'))).toBe(true);
    expect(scene.panels.some(panel=>panel.role==='side-l' && panel.materialId===carcassStock)).toBe(true);
    expect(scene.panels.some(panel=>panel.role==='fixed-fascia' && panel.materialId===nicheStock)).toBe(true);
    const glb = makeGlb(scene);
    const doc = JSON.parse(glb.toString('utf8',20,20+glb.readUInt32LE(12)));
    const exported = (id:string) => doc.materials[scene.materials.findIndex(mat=>mat.id===id)];
    expect(exported(faceStock)).toMatchObject({pbrMetallicRoughness:{roughnessFactor:.86},
      extras:{product:{manufacturer:'IDM Eterno',article:'ETW01'},appearanceEstimate:true,thicknessEstimate:true}});
    expect(exported(faceStock).pbrMetallicRoughness.baseColorTexture).toBeUndefined();
    expect(exported(carcassStock).pbrMetallicRoughness.baseColorTexture.index).toEqual(expect.any(Number));
    expect(spec.assumptions.filter(note=>note.includes('ETW01'))).toHaveLength(1);

    const rate = { sku:'ETW01', unit:'м²' as const, purchaseUnitSize:'2', purchaseUnitName:'лист', price:'150.00' };
    const rates: RateSnapshot = {version:'qa',effectiveFrom:'2026-01-01',currency:'BYN',items:[{id:'other-etw01-board',...rate}]};
    const line = (estimate:ReturnType<typeof estimateScene>) => estimate.groups.flatMap(group=>group.items).find(item=>item.id===faceStock);
    expect(line(estimateScene(scene,spec,rates))).toMatchObject({sku:'ETW01',unitPrice:null,amount:null,priceStatus:'missing'});
    rates.items[0].id=faceStock;
    expect(line(estimateScene(scene,spec,rates))).toMatchObject({sku:'ETW01',unitPrice:'75',priceStatus:'estimated'});
  });

  it('не переопределяет подписанную облицовку и не принимает древесный задник за однотонную панель', async () => {
    const reference = await surfaceImage();
    const declared = {...base,finishes:{wall:'board-oak'}};
    expect((await refineFacadeLayout(declared,reference,[],[card],brief)).finishes?.wall).toBe('board-oak');
    expect((await refineFacadeLayout(base,reference,[],[card],brief+' Задняя стенка ниши из ЛДСП под дуб.')).finishes?.wall).toBeUndefined();
    expect((await refineFacadeLayout(base,await surfaceImage(true),[],[card],brief)).finishes?.wall).toBeUndefined();
    expect(material('board-oak')).toMatchObject({thickness:16});
    expect(material('board-oak').product).toBeUndefined();
  });

  it('различает торец горизонтальной детали и отдельно размеченный задник ниши', async () => {
    const image=await surfaceImage(), marked=structuredClone(base);
    marked.accessories.push({id:'deck-edge',kind:'panel',parentId:'case',bbox:[473,642,890,650],
      basis:'Торец дна ниши с древесным рисунком.'});
    expect((await refineFacadeLayout(marked,image,[],[card],brief)).finishes?.wall).toBe(nicheStock);
    marked.accessories[1].bbox=[473,295,890,650];
    marked.accessories[1].basis='Самостоятельная вертикальная декоративная облицовка.';
    expect((await refineFacadeLayout(marked,image,[],[card],brief)).finishes?.wall).toBeUndefined();
  });

  it('переносит доказательство древесной фактуры из подписанной полосы при смене роли и разделении',async()=>{
    const mixed=structuredClone(base), block=mixed.blocks[0];
    block.faces=block.faces.filter(face=>face.kind!=='fixed');
    block.faces.push({kind:'drawer',bbox:[473,650,890,845],repeat:'y',count:3,basis:'Три одинаковые панели с древесным декором'});
    const sources=[{...card,requirements:[...card.requirements,'Внутреннее наполнение: открытая ниша и обувная полка']}];
    const refined=await refineFacadeLayout(mixed,await surfaceImage(false,false,true),[],sources,brief);
    const boards=refined.blocks[0].faces.filter(face=>face.kind==='fixed');
    expect(boards).toHaveLength(3);
    expect(boards.every(face=>face.finish===carcassStock&&face.basis!=='Три одинаковые панели с древесным декором')).toBe(true);
    expect(mixed.blocks[0].faces.some(face=>face.kind==='drawer'&&face.finish===undefined)).toBe(true);
  });

  it('при пустых finish и basis использует пиксели и две реально объявленные отделки',async()=>{
    const unspecified=structuredClone(base);
    for(const face of unspecified.blocks[0].faces){delete face.finish;delete face.basis;}
    const reference=await surfaceImage();
    const {blocks,finishes}=await refineFacadeLayout(unspecified,reference,[],[card],brief);
    expect(blocks[0].faces.filter(face=>face.finish===carcassStock).map(face=>face.kind)).toEqual(['fixed','fixed','fixed']);
    expect(finishes?.wall).toBe(nicheStock);
    const plain=await refineFacadeLayout(unspecified,await surfaceImage(false,false,true),[],[card],brief);
    expect(plain.blocks[0].faces.every(face=>!face.finish)).toBe(true);
    const withoutAlternate={...card,requirements:['Корпус: ЛДСП с древесным декором','Фасад: МДФ Eterno Symphony ETW01']};
    const single=await refineFacadeLayout(unspecified,reference,[],[withoutAlternate],brief);
    expect(single.blocks[0].faces.every(face=>!face.finish)).toBe(true);
    expect(single.finishes?.wall).toBeUndefined();
    const explicitlyUniform=await refineFacadeLayout(unspecified,reference,[],[card],brief+' Все фасады только из МДФ ETW01.');
    expect(explicitlyUniform.blocks[0].faces.filter(face=>face.kind!=='open').every(face=>face.finish===faceStock)).toBe(true);
  });

  it('исправляет обе выставленные моделью отделки по контрасту фактуры на одном фото',async()=>{
    const swapped=structuredClone(base);
    for(const face of swapped.blocks[0].faces){
      if(face.kind==='door')face.finish='ЛДСП с древесным декором, светлый беж';
      if(face.kind==='fixed')face.finish='МДФ Eterno Symphony ETW01, светлый глянец/эмаль';
      if(face.kind==='open')face.finish='ЛДСП с древесным декором';
    }
    const refined=await refineFacadeLayout(swapped,await surfaceImage(),[],[card],brief);
    expect(refined.blocks[0].faces.filter(face=>face.kind==='door').map(face=>face.finish)).toEqual([faceStock,faceStock]);
    expect(refined.blocks[0].faces.filter(face=>face.kind==='fixed').map(face=>face.finish)).toEqual(Array(3).fill(carcassStock));
    expect(refined.finishes?.wall).toBe(nicheStock);
    const {spec}=compileFastCasework({layout:refined,brief,notes:[card],views:[]});
    const scene=compileScene(spec);
    expect(scene.panels.filter(panel=>panel.role==='front').every(panel=>panel.materialId===faceStock)).toBe(true);
    expect(scene.materials.find(stock=>stock.id===faceStock)?.roughness).toBe(.86);
  });

  it('исправляет отделку уже неподвижных полос по исходнику, сохраняя задник и дверцы прежней редакции',async()=>{
    const frozen=structuredClone(base);
    const [block]=frozen.blocks;
    for(const face of block.faces.filter(face=>face.kind==='fixed'))face.finish=faceStock;
    const source={layout:frozen,brief,notes:[card]};
    const {spec:current}=compileFastCasework(source);
    const previousScene=JSON.parse(JSON.stringify(compileScene(current)));
    const raster=await caseworkTopologyRaster(await surfaceImage(false,true,true));
    const text='3 ящика которые ты сделал - не соответствуют референсу, это глухие панели.';
    const result=applyScopedCaseworkTopology(frozen,readCaseworkTopologyFeedback(text),false,text,raster,undefined,undefined,source);
    if('unresolved' in result)throw Error(result.unresolved);
    expect(result.targets.fronts).toMatchObject([{from:'fixed',to:'fixed',count:3,reviewedFixedBank:'finish'}]);
    const candidate=compileFastCasework({...source,layout:result.layout});
    const spec=mergeCaseworkEdit({beforeSpec:current,candidateSpec:candidate.spec,beforeLayout:frozen,
      afterLayout:result.layout,targets:result.targets,beforeScene:previousScene});
    const next=JSON.parse(JSON.stringify(compileScene(spec)));
    expect(summarizeCaseworkEdit(previousScene,next,result.targets,text)).toContain('Отделка неподвижных полос');
    const stock=(part:{materialId:string})=>next.materials.find((item:{id:string})=>item.id===part.materialId);
    const band=next.panels.filter((part:{name:string})=>part.name.startsWith('Неподвижная отделочная панель'));
    expect(band).toHaveLength(3);
    expect(band.every((part:{materialId:string})=>(stock(part)?.baseMaterialId??part.materialId)===carcassStock)).toBe(true);
    const other=(part:{name:string})=>!part.name.startsWith('Неподвижная отделочная панель');
    expect(next.panels.filter(other).sort((a:{id:string},b:{id:string})=>a.id.localeCompare(b.id))).toEqual(
      previousScene.panels.filter(other).sort((a:{id:string},b:{id:string})=>a.id.localeCompare(b.id)));
    expect(next.solids).toEqual(previousScene.solids);
    expect(next.motions).toEqual(previousScene.motions);
  });

  it('соблюдает адресную отделку по заданию и отличает её от предположений визуальной карточки',async()=>{
    const opts=structuredClone(base);
    for(const face of opts.blocks[0].faces)delete face.finish;
    const command='Левые фасады: ЛДСП с древесным декором.';
    const opposite='Левые дверцы: МДФ Eterno Symphony ETW01.';
    const written={...card,requirements:[...card.requirements,command]};
    const untrusted={...written,transcribed:undefined};
    const image=await surfaceImage();
    const finish=(layout:FastPerception)=>layout.blocks[0].faces.filter(face=>face.kind==='door').sort((a,b)=>a.bbox[0]-b.bbox[0])[0]?.finish;
    const fromCard=await refineFacadeLayout(opts,image,[],[written],brief);
    expect(finish(fromCard)).toBe(carcassStock);
    const explicit=await refineFacadeLayout(opts,image,[],[written],brief+' '+opposite);
    expect(finish(explicit)).toBe(faceStock);
    const providerOnly=await refineFacadeLayout(opts,image,[],[untrusted,card],brief);
    expect(finish(providerOnly)).toBe(faceStock);
    const {spec}=compileFastCasework({layout:fromCard,brief,notes:[written],views:[]});
    const actual=compileScene(spec).panels.filter(panel=>panel.role==='front').sort((a,b)=>a.min[0]-b.min[0]);
    expect(actual[0].materialId).toBe(carcassStock);
    expect(actual.at(-1)?.materialId).toBe(faceStock);
  });

  it('сохраняет объявленную пару отделок без привязки к одному производителю',()=>{
    const makeCard=(row:string)=>({...card,requirements:['Корпус: ЛДСП с древесным декором',row]});
    expect(storageOrder(brief,[makeCard('Фасад: МДФ бежевый матовый, ЛДСП светлое дерево')])).toMatchObject({
      frontMaterial:'front-beige-matte-preview-18',facadeAlternatives:[carcassStock],
    });
    expect(storageOrder(brief,[makeCard('Фасад: МДФ Eterno Symphony ETW01, ЛДСП EGGER H3157 ST12 Дуб Виченца')])).toMatchObject({
      frontMaterial:faceStock,facadeAlternatives:['board-egger-h3157-st12-16'],
    });
  });

  it('сопоставляет отметки верхней и нижней плоскостей с корпусом, оставляет самостоятельную полку древесной',()=>{
    const layout=structuredClone(base);
    layout.finishes={wall:nicheStock};
    layout.accessories.push(
      {id:'upper-cap',parentId:'case',kind:'shelf',bbox:[473,283,890,296]},
      {id:'lower-cap',parentId:'case',kind:'shelf',bbox:[473,639,890,650],projection:'flush'},
      {id:'actual-shelf',parentId:'case',kind:'shelf',bbox:[473,460,890,470],depthMm:170},
    );
    const {spec}=compileFastCasework({layout,brief,notes:[card],views:[]});
    const scene=compileScene(spec);
    const shelf=scene.panels.filter(panel=>panel.role==='shelf');
    expect(shelf).toHaveLength(1);
    expect(shelf[0]).toMatchObject({id:expect.stringContaining('actual-shelf'),materialId:carcassStock});
    expect(shelf[0].max[1]-shelf[0].min[1]).toBeCloseTo(16,5);
    expect(shelf[0].max[2]-shelf[0].min[2]).toBeCloseTo(170,5);
    const lining=scene.panels.find(panel=>panel.materialId===nicheStock)!;
    expect(lining.name).toContain('ниши');
    expect(shelf[0].max[2]).toBeCloseTo(lining.min[2],5);
  });
});
