import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { emptyDimensionSources, prepareCaseworkDimensions } from '../src/dimension-casework.js';
import { locateRearGripRows, measureDrawerPhotoDatums } from '../src/drawer-photo-datums.js';
import { applyRasterCornerProfiles, verifyPhotographedDrawerBank } from '../src/fast-appearance-corners.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { fastPerceptionSchema, type FastPerception } from '../src/fast-perception.js';
import { asCaseworkPhotoObservation, perceivePhotoDimensions, readPhotoDimensions } from '../src/photo-dimension-perception.js';
import type { PhotoDimensionPerception } from '../src/photo-dimension-perception.js';
import { readPhotoScaleReference } from '../src/photo-reference-scale-review.js';
import { compileScene } from '../src/scene.js';

function image(lines: readonly number[]) {
  const width = 500, height = 540, data = Buffer.alloc(width * height * 3, 180);
  for (let y = 57; y < 456; y++) for (let x = 91; x < 412; x++) {
    const groove = x > 112 && x < 391 && lines.some(line => Math.abs(line - y) <= 2);
    data.set(groove ? [35, 26, 18] : [119, 84, 60], 3 * (y * width + x));
  }
  return { width, height, data };
}

function rawDrawerBank(corners: unknown, mounting: unknown = { support: 'floor' }) {
  return { kind: 'cabinet', subject: 'Комод', sources: [{ image: 1, role: 'appearance' }],
    overview: { image: 1, pose: 'front', framing: 'full', quad: [[91,57],[412,57],[412,455],[91,455]] },
    cabinet: { frontCorners: corners, mounting, faces: [76,154,254,351].map((top,index,edges)=>({
      kind: 'drawer', bbox: [112,top,391,(edges[index+1]??455)-2],
    })) } };
}

const photographSize={width:500,height:540};
const cameraAnswer=(value:unknown)=>({role:'assistant',content:JSON.stringify(value)});
const rounded=(sides:unknown='both',evidence:unknown='Лицо неподвижной обвязки плавно переходит в боковины.')=>
  ({round:true,kind:'front-to-side',sides,evidence});

async function roundedBankImage(framed:boolean) {
  const raster=image([76,154,254,351]);
  if(framed)for(let y=57;y<456;y++)for(const x of [112,113,390,391])
    raster.data.set([42,31,21],3*(y*raster.width+x));
  return sharp(raster.data,{raw:{width:raster.width,height:raster.height,channels:3}}).png().toBuffer();
}

describe('Передние межфасадные проёмы по исходному фото', () => {
  it('сохраняет подтверждаемый поворот при скалярном обозначении сторон и свободном описании',()=>{
    const read=(corners:unknown)=>{
      const photo=readPhotoDimensions(cameraAnswer(rawDrawerBank(corners)),[photographSize],'json');
      if(photo.kind!=='cabinet')throw Error('Нужен исходный банк ящиков.');
      return photo.cabinet?.frontCorners;
    };
    expect(read(rounded())).toMatchObject({kind:'front-to-side',sides:['left','right'],
      basis:'Лицо неподвижной обвязки плавно переходит в боковины.'});
    expect(read(rounded()).evidence).toBeUndefined();
    expect(read(rounded('right','visual'))).toMatchObject({sides:['right'],evidence:'visual'});
    expect(read(rounded('right','visual')).basis).toBeUndefined();
    expect(read(rounded(['not a side','left'])).sides).toEqual(['left']);
  });

  it('подтверждает все захваты и две неподвижные границы исходными пикселями перед пропуском дочитывания',async()=>{
    const photo=readPhotoDimensions(cameraAnswer(rawDrawerBank(rounded())),[photographSize],'json');
    const layout=asCaseworkPhotoObservation(photo,[photographSize])!;
    const covered=await roundedBankImage(true);
    const actual=await verifyPhotographedDrawerBank(layout,covered,'',[]);
    expect(actual?.drawerPhotoDatums?.aboveBottomPx).toHaveLength(4);
    expect(actual?.frontCorners?.photoProfile?.columns).toHaveLength(4);
    expect(actual?.faces.every(face=>face.pull?.milling==='edge-open'&&face.pull.openEdge==='top')).toBe(true);
    const flat=await roundedBankImage(false);
    expect(await verifyPhotographedDrawerBank(layout,flat,'',[])).toBeUndefined();
    expect(await verifyPhotographedDrawerBank(layout,covered,'Ящики открываются от нажатия.',[])).toBeUndefined();
  });

  it('сужает чтение до нового ориентира и игнорирует предложенные изменения корпуса',async()=>{
    const p=readPhotoDimensions(cameraAnswer(rawDrawerBank(rounded())),[photographSize],'json');
    if(p.kind!=='cabinet')throw Error('Нужна сохранённая разметка.');
    const raster=await roundedBankImage(true);
    const input={text:'Кувшин на комоде — 26 см в высоту, это ориентир масштаба.',current:null,history:[],
      images:[{source:'project' as const,name:'drawer.png',mimeType:'image/png',data:raster.toString('base64')}]};
    const item={kind:'other',image:1,label:'Кувшин',plane:'parallel-offset',relation:'on-product',
      basis:'Кувшин в верхней области с опорой на крышку.',quad:[[134,12],[171,12],[171,56],[134,56]],
      span:{axis:'height',from:[150,12],to:[150,56],valueMm:260,source:'user',quote:'26 см в высоту',projection:'front-parallel'}};
    const operations:string[]=[];
    const proposed=cameraAnswer({anchors:[item,{...item,label:'Комод',relation:'unrelated'}],cabinet:{faces:[{kind:'door'}]}});
    const result=await readPhotoScaleReference(input,p,photographSize,{session:'reference',deadline:Infinity,call:async request=>{
      operations.push(request.outputValidator!.operation);
      expect(request.outputValidator!.validate(proposed)).toBe(true);
      return proposed;
    }});
    expect(operations).toEqual(['furniture_locate_photo_scale_reference']);
    expect(result.map(anchor=>[anchor.label,anchor.span?.valueMm])).toEqual([['Кувшин',260]]);
    expect(p.cabinet?.faces.map(face=>face.kind)).toEqual(['drawer','drawer','drawer','drawer']);
  });

  it('сохраняет дочитывание, когда кроме линии захватов не подтверждена опора',async()=>{
    const raster=await roundedBankImage(true);
    const input={text:'Комод по фотографии.',current:null,history:[],images:[{mimeType:'image/png',data:raster.toString('base64')}]};
    const first=rawDrawerBank(rounded(),{support:'unknown'}), operations:string[]=[];
    await perceivePhotoDimensions(input,{session:'mount',deadline:Infinity,call:async request=>{
      const operation=request.forceTool??request.outputValidator!.operation;
      operations.push(operation);
      if(operations.length===1)return cameraAnswer(first);
      return {role:'assistant',tool_calls:[{id:'mount',type:'function',function:{name:operation,
        arguments:JSON.stringify({cabinet:{mounting:{support:'floor'}}})}}]};
    }},{imageSizes:[photographSize],constructionDetails:[]});
    expect(operations).toEqual(['furniture_perceive_photo_dimensions','furniture_perceive_photo_dimensions']);
  });

  it('находит все совместимые тёмные горизонтали, отклоняет лишнюю или недостающую', () => {
    const frame = [88, 53, 415, 452] as const, limbs = [91, 112, 390, 411] as const;
    const read = (lines: number[]) => measureDrawerPhotoDatums(image(lines), [...frame], [...limbs], 4);
    expect(read([76, 154, 254, 351])).toMatchObject({ widthPx: 320 });
    expect(read([76, 154, 351])).toBeUndefined();
    expect(read([76, 154, 212, 254, 351])).toBeUndefined();
  });

  it('находит верхний захват по концам обеих боковин, когда рамка распознавания начинается на самом захвате', () => {
    const columns: [number, number, number, number] = [91, 112, 390, 411];
    const aligned = measureDrawerPhotoDatums(image([76, 154, 254, 351]), [88, 53, 415, 452], columns, 4);
    const clipped = measureDrawerPhotoDatums(image([76, 154, 254, 351]), [88, 76, 415, 452], columns, 4);
    expect(aligned?.elevation?.topPx).toBe(57);
    expect(clipped).toEqual(aligned);
    expect(measureDrawerPhotoDatums(image([154, 254, 351]), [88, 76, 415, 452], columns, 4)).toBeUndefined();
  });

  it('проверяет, где обе наружные грани заканчиваются, и пропускает закрытый контур', () => {
    const raster = image([76, 154, 254, 351]);
    const measure = (view: typeof raster) => measureDrawerPhotoDatums(view, [88, 53, 415, 452], [91, 112, 390, 411], 4);
    const observed = { widthPx: 320, elevation: { topPx: 57, bottomPx: 455, imageHeightPx: 540 } };
    expect(measure(raster)).toMatchObject(observed);
    for (const [left, top, right, bottom] of [[77, 20, 102, 108], [400, 428, 423, 490]]) {
      const covered = { ...raster, data: Buffer.from(raster.data) };
      for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) covered.data.set([128, 95, 75], 3 * (y * raster.width + x));
      expect(measure(covered)?.aboveBottomPx).toHaveLength(4);
      expect(measure(covered)?.elevation).toBeUndefined();
    }
  });

  it('регистрирует корпус за пределами узкого поиска по коробке и игнорирует границу фона', () => {
    const raster = image([76, 154, 254, 351]);
    for (let y = 0; y < raster.height; y++) {
      for (let x = 440; x < raster.width; x++) raster.data.set([247, 232, 215], 3 * (y * raster.width + x));
      if (y < 57 || y > 455) continue;
      for (const x of [112, 113, 390, 391]) raster.data.set([46, 32, 22], 3 * (y * raster.width + x));
    }
    const layout = fastPerceptionSchema.parse({ visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{
      id: 'cabinet', kind: 'cabinet', bbox: [180, 99, 880, 844],
      faces: [{ kind: 'drawer', count: 4, bbox: [226, 136, 786, 844] }],
      frontCorners: { round: true, kind: 'front-to-side' },
    }], accessories: [] });
    const checked = applyRasterCornerProfiles(layout, raster).blocks[0];
    expect(checked.frontCorners?.photoProfile?.columns).toHaveLength(4);
    for (const [index, x] of [91, 113, 391, 412].entries())
      expect(Math.abs(checked.frontCorners!.photoProfile!.columns[index] - x)).toBeLessThanOrEqual(1);
    expect(checked.drawerPhotoDatums?.elevation).toEqual({ topPx: 57, bottomPx: 455, imageHeightPx: 540 });
    expect(checked.drawerPhotoDatums?.aboveBottomPx).toHaveLength(4);
    for (const [index, y] of [76, 154, 254, 351].entries())
      expect(Math.abs(checked.drawerPhotoDatums!.aboveBottomPx[index] - (455 - y))).toBeLessThanOrEqual(1);
    expect(layout.blocks[0].frontCorners?.photoProfile).toBeUndefined();

    // A vertical edge that continues well above the top has no reliable product termination.
    for (let y = 0; y < 57; y++) for (let x = 400; x < 412; x++)
      raster.data.set([119, 84, 60], 3 * (y * raster.width + x));
    expect(applyRasterCornerProfiles(layout, raster).blocks[0].frontCorners?.photoProfile).toBeUndefined();
  });

  it('считает оба габарита по измеренному фасаду и не меняет заданные размеры или глубину', () => {
    const { width, height, data } = image([76, 154, 254, 351]);
    const layout = fastPerceptionSchema.parse({ visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{
      id: 'cabinet', name: 'Комод', kind: 'cabinet', bbox: [176, 98, 830, 837],
      faces: [{ kind: 'drawer', count: 4, repeat: 'y', bbox: [224, 140, 780, 837] }],
      drawerPhotoDatums: measureDrawerPhotoDatums({ width, height, data }, [88, 53, 415, 452], [91, 112, 390, 411], 4),
      frontCorners: { round: true, kind: 'front-to-side', photoProfile: { image: 1, widthPx: width, columns: [91, 112, 390, 411] } },
    }], accessories: [] });
    const observation: Extract<PhotoDimensionPerception, { kind: 'cabinet' }> = { kind: 'cabinet', subject: 'Комод',
      sources: [{ image: 1, role: 'appearance' }],
      overview: { image: 1, framing: 'full', pose: 'front', quad: [[100, 67], [400, 67], [400, 437], [100, 437]] },
      productEdges: [
        { image: 1, axis: 'width', from: [100, 230], to: [400, 230], projection: 'front-parallel' },
        { image: 1, axis: 'height', from: [240, 67], to: [240, 437], projection: 'front-parallel' },
        { image: 1, axis: 'depth', from: [100, 230], to: [400, 230], projection: 'front-parallel' },
      ],
      anchors: [{ id: 'vase', kind: 'other', label: 'Ваза', image: 1, plane: 'different', relation: 'on-product',
        basis: 'Ваза стоит на крышке изделия.', span: { axis: 'height', from: [192, 4], to: [192, 84],
          source: 'user', quote: '20 см в высоту', valueMm: 200, projection: 'front-parallel' },
        quad: [[190, 4], [230, 4], [230, 84], [190, 84]] }],
    };
    const brief = 'Сделай комод по фото. Ваза на комоде — 20 см в высоту, используй как ориентир.';
    const sources = { ...emptyDimensionSources(), sizes: [{ width, height }] };
    const dimensions = prepareCaseworkDimensions(layout, brief, sources, observation).groups[0].dimensions;
    expect(dimensions[0]).toMatchObject({ id: 'width', valueMm: 800, source: 'estimated' });
    expect(dimensions[1]).toMatchObject({ id: 'height', valueMm: 995, source: 'estimated' });
    expect(dimensions[2]).toMatchObject({ id: 'depth', valueMm: 400, source: 'assumed' });
    const signed = prepareCaseworkDimensions(layout, brief + ' Габариты изделия 865 × 930 × 432 мм.', sources, observation);
    expect(signed.groups[0].dimensions.map(row => [row.valueMm, row.source])).toEqual([[865, 'user'], [930, 'user'], [432, 'user']]);
    const partial = prepareCaseworkDimensions(layout, brief, sources, { ...observation, overview: { ...observation.overview, framing: 'partial' } });
    expect(partial.groups[0].dimensions.slice(0, 2).map(row => row.valueMm)).not.toEqual([800, 995]);
  });

  it('выставляет центры реальных проёмов и сохраняет заводские J-зазоры', () => {
    const width = 960, height = 1200, imageHeight = 420;
    const gaps = { widthPx: 320, aboveBottomPx: [379, 299, 199, 104] };
    const blocks: FastPerception['blocks'] = [{ id: 'cabinet', name: 'Комод', kind: 'cabinet', bbox: [0, 30, 1000, 984],
      dimensions: { widthMm: width, heightMm: height, depthMm: 430 }, drawerPhotoDatums: gaps,
      frontCorners: { round: true, kind: 'front-to-side', photoProfile: { image: 1, widthPx: 500, columns: [91, 112, 390, 411] } },
      faces: [70, 152, 250, 334].map((top, index, ys) => ({ kind: 'drawer', count: 1,
        bbox: [66, Math.round(top / imageHeight * 1000), 934, Math.round((ys[index + 1] ?? 412) / imageHeight * 1000)],
        pull: { kind: 'recessed', milling: 'edge-open', openEdge: 'top', form: 'recess' } })),
    }];
    const seen: FastPerception = { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks, accessories: [] };
    const { spec } = compileFastCasework({ layout: seen, brief: 'Размеры 960 × 1200 × 430 мм. Четыре ящика.' });
    const scene = compileScene(spec), fronts = scene.panels.filter(panel => panel.role === 'drawer-front').sort((a, b) => b.max[1] - a.max[1]);
    expect(fronts).toHaveLength(4);
    expect(scene.solids?.filter(part => part.role === 'front-corner')).toHaveLength(2);
    const rail = scene.panels.find(panel => panel.role === 'fixed-fascia' && panel.name.includes('сверху'))!;
    for (const [i, panel] of fronts.entries()) {
      const ceiling = i === 0 ? rail.min[1] : fronts[i - 1].min[1];
      expect((ceiling + panel.max[1]) / 2).toBeCloseTo(gaps.aboveBottomPx[i] * width / gaps.widthPx, 2);
      expect(ceiling - panel.max[1]).toBeGreaterThanOrEqual(21.99);
      expect(panel.milling?.[0]).toMatchObject({ boundary: 'edge-open', face: 'max' });
    }
    expect(locateRearGripRows({ ...gaps, aboveBottomPx: [400, 299, 199, 104] }, width, height, 16, 2)).toBeUndefined();
  });
});
