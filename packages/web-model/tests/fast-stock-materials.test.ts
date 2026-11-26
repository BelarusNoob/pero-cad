import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { estimateScene, type RateSnapshot } from '../src/estimate.js';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { declaredCatalogStock, normalizeDeclaredArticles } from '../src/fast-stock.js';
import { makeGlb } from '../src/glb.js';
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

function surfaceImage(woodInNiche = false) {
  const width = 750, height = 1000, channels = 3;
  const data = Buffer.alloc(width * height * channels);
  for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
    const at = 3 * (y * width + x), right = x / width > .473 && x / width < .89;
    const inNiche = right && y>=280 && y<650;
    const wood = right && y>=650 && y<845 || inNiche && woodInNiche;
    const color = wood ? [199,172,142] : inNiche ? [157,143,130] : [204,193,179];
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
});
