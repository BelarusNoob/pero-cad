import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { readObliqueDrawerBank, shouldReadDrawerBank } from '../src/casework-drawer-bank.js';
import { readBottomCarcaseRim } from '../src/casework-drawer-bank-optics.js';
import { cabinetBodyLabel, namedCaseworkBottomDatums, readCaseworkMountDatum, requestsCabinetBodyOnly } from '../src/casework-mount-datum.js';
import { planConstructionReview } from '../src/construction-review.js';
import { explicitEnvelope } from '../src/dimensions.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { resolvePhotoMount } from '../src/fast-casework-niche-mount.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { StepContext } from '../src/model-steps.js';
import type { PhotoDimensionPerception } from '../src/photo-dimension-perception.js';
import { namedReferenceDimensions, requestedProductDimensions } from '../src/reference-measurements.js';
import { compileScene } from '../src/scene.js';

const brief = 'Сделай корпус и ящики комода. Размер закрытого корпуса 510 × 632 × 475 мм. Фасады вкладные.';
const height = 632;
const size = {width: 800, height: 480};
const mounting = {support:'legs' as const, evidence:'visual' as const, gap:[150,840,700,980] as [number,number,number,number]};
const layout = (): FastPerception => ({visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],blocks:[{
  id:'case',name:'Комод',kind:'cabinet',bbox:[150,100,700,840],mounting,
  faces:[{kind:'fixed',bbox:[160,100,690,120],basis:'Кромка крышки над ящиками.'},
    {kind:'drawer',bbox:[160,122,690,270]}, {kind:'drawer',bbox:[160,275,690,500]}, {kind:'drawer',bbox:[160,504,690,832]}],
}]});
const observed = (): Extract<PhotoDimensionPerception,{kind:'cabinet'}> => ({
  kind:'cabinet',subject:'Комод',sources:[{image:1,role:'appearance'}],
  overview:{image:1,pose:'front',framing:'full',quad:[[120,48],[560,48],[560,403],[120,403]]},
  cabinet:{faces:layout().blocks[0].faces},
});

describe('Отметка корпуса и состав изделия из задания', () => {
  it('отделяет заданную отметку от высоты корпуса и от длины ориентира', () => {
    const text = brief + ' Низ корпуса на высоте 8,4 см.';
    expect(explicitEnvelope(text)).toEqual({width:510,height:632,depth:475});
    expect(requestedProductDimensions(text,'Комод с ящиками').envelope.height).toBeUndefined();
    expect(readCaseworkMountDatum(text)).toEqual({axis:'bottom',heightMm:84});
    expect(namedReferenceDimensions('Ваза на тумбе на высоте 80 см. Высота вазы 240 мм.','Ваза')).toEqual({height:240});
    expect(readCaseworkMountDatum('Низ фасада на высоте 87 мм.')).toBeUndefined();
    expect(readCaseworkMountDatum('Ось монтажной шины на высоте 87 мм.')).toEqual({axis:'hardware',heightMm:87});
  });

  it.each([
    ['От чистового пола до нижней плоскости корпуса — 0,84 м.',840],
    ['Низ комода на отметке 7 мм.',7],
    ['Нижняя грань корпуса 95 мм от пола.',95],
    ['Низ корпуса на высоте 0 мм.',0],
  ])('сохраняет заданную отметку %s без выбора конструкции опоры', (datum,y) => {
    const block = layout().blocks[0];
    expect(resolvePhotoMount(block,height,[brief,datum],true,new Set())).toEqual({
      mounting:{elevation:y,source:'user',support:'unknown'},suppressPlinth:true,
    });
    expect(resolvePhotoMount({...block,mounting:undefined},height,[brief,datum],true,new Set()).mounting?.elevation).toBe(y);
  });

  it('сохраняет явную ножку или навес и не принимает координату фасада как отметку корпуса', () => {
    expect(requestsCabinetBodyOnly('Сделай только корпус шкафа, без подвеса.')).toBe(true);
    expect(cabinetBodyLabel('Комод с ящиками, белый, на ножках')).toBe('Комод с ящиками, белый');
    const ordinary = 'Сделай комод с ящиками. Размер корпуса 510 × 632 × 475 мм.';
    expect(requestsCabinetBodyOnly(ordinary)).toBe(false);
    expect(requestsCabinetBodyOnly('Собери корпус и ящики тумбы с деревянными ножками.')).toBe(false);
    const legs = brief+' Сделай ножки высотой 120 мм.';
    expect(requestsCabinetBodyOnly(legs)).toBe(false);
    expect(resolvePhotoMount(layout().blocks[0],height,[legs],true,new Set()).legs?.height).toBe(120);
    const wall = brief+' Подвесной корпус. Низ корпуса на высоте 980 мм.';
    expect(requestsCabinetBodyOnly(wall)).toBe(false);
    expect(resolvePhotoMount(layout().blocks[0],height,[wall],true,new Set()).mounting).toEqual({elevation:980,source:'user',support:'wall'});
    const block = layout().blocks[0], ambiguous='Низ корпуса на высоте 63 мм. Низ корпуса на высоте 74 мм.';
    expect(namedCaseworkBottomDatums(ambiguous)).toEqual([63,74]);
    expect(()=>resolvePhotoMount(block,height,[brief,ambiguous],true,new Set())).toThrow('одну допустимую отметку');
    expect(()=>resolvePhotoMount(block,height,[brief,'Низ корпуса на высоте −9 мм.'],true,new Set())).toThrow('одну допустимую отметку');
    expect(resolvePhotoMount(block,height,[brief,'Низ фасада на высоте 87 мм.'],true,new Set()).mounting?.elevation).toBe(0);
  });
});

describe('Видимые ящики отдельного корпуса', () => {
  it('узкий торец крышки не блокирует чтение фасадов, настоящая фальшпанель сохраняется', () => {
    const first=observed();
    expect(shouldReadDrawerBank(first,brief)).toBe(true);
    first.cabinet!.faces[0].basis='Неподвижная декоративная накладка на фасаде.';
    expect(shouldReadDrawerBank(first,brief)).toBe(false);
    first.cabinet!.faces[0].basis='Кромка крышки над ящиками.';
    expect(shouldReadDrawerBank(first,brief+' Добавь глухую фасадную панель сверху.')).toBe(false);
    first.cabinet!.faces[0].bbox=[160,110,690,180];
    expect(shouldReadDrawerBank(first,brief)).toBe(false);
  });

  it('отличает кандидат торца днища от отдельно заданной планки или несмежного элемента', () => {
    const first=observed(), rim=first.cabinet!.faces[0];
    Object.assign(rim,{basis:'Нижняя планка каркаса под выдвижным фасадом.',bbox:[160,832,690,872]});
    expect(shouldReadDrawerBank(first,brief)).toBe(true);
    expect(shouldReadDrawerBank(first,brief+' Нужна отдельная нижняя планка.')).toBe(false);
    rim.bbox=[160,851,690,880];
    expect(shouldReadDrawerBank(first,brief)).toBe(false);
    rim.bbox=[160,832,690,905];
    expect(shouldReadDrawerBank(first,brief)).toBe(false);
  });

  it('подтверждает торец по устойчивому выходу на фон и отвергает шов посреди широкой нижней полосы', async () => {
    const source=(terminal:number, falseSeam=false)=>{
      const texture=Buffer.alloc(320*260,55);
      for(let y=44;y<terminal;y++)texture.fill(falseSeam&&y>=183&&y<=187?79:209,y*320+48,y*320+273);
      return sharp(texture,{raw:{width:320,height:260,channels:1}}).png().toBuffer();
    };
    const plane: [number,number][]=[[60,45],[260,45],[260,218],[60,218]], hint=[48,168,272,219] as const;
    const real=await readBottomCarcaseRim(await source(186),plane,168,hint,1);
    expect(real?.visibleRimMm).toBeGreaterThanOrEqual(16);
    expect(real?.visibleRimMm).toBeLessThan(21);
    expect(await readBottomCarcaseRim(await source(230,true),plane,168,hint,1)).toBeUndefined();
    expect(await readBottomCarcaseRim(await source(186),plane,145,hint,1)).toBeUndefined();
  });

  it('не удаляет нижнюю деталь по одному текстовому описанию и не просит модель угадывать её при пустых пикселях', async () => {
    const photo=await sharp({create:{...size,channels:3,background:'#ddd'}}).png().toBuffer();
    const shape=layout();
    Object.assign(shape.blocks[0].faces[0],{basis:'Торец днища.',bbox:[160,832,690,872]});
    const read=vi.fn<StepContext['call']>();
    const result=await readObliqueDrawerBank({text:brief,current:null,history:[],images:[{mimeType:'image/png',data:photo.toString('base64')}]},
      shape,[size],{session:'no-optical-proof',deadline:Infinity,call:read});
    expect(result).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(shape.blocks[0].faces[0]).toMatchObject({kind:'fixed',basis:'Торец днища.'});
  });

  it('при смешанном фасаде продолжает проверять детали с доступной оптикой без заявки на монтаж', () => {
    const shape=observed();
    const ordinary=planConstructionReview(shape,'Сделай белый комод по фотографии.',[size]);
    const scope=planConstructionReview(shape,brief,[size]);
    expect(ordinary?.features).toContain('mount');
    expect(scope?.features).toContain('pulls');
    expect(scope?.features).not.toContain('mount');
  });

  it('узкое чтение возвращает три неравных вкладных фасада без полей внешних опор', async () => {
    const photo = await sharp({create:{...size,channels:3,background:'#d8d4c9'}}).png().toBuffer();
    const read = vi.fn<StepContext['call']>(async () => ({role:'assistant',content:JSON.stringify({
      count:3,facadeQuad:[[128,57],[544,57],[544,393],[128,393]],seams:[.205,.54],grip:'none',frontFit:'inset',
      cabinetBounds:[120,48,560,403],bodyCorner:'straight',basis:'На лицевой плоскости различимы три ящика с разными высотами.',
    })}));
    const text=brief+' Низ корпуса на высоте 72 мм.';
    const outcome=await readObliqueDrawerBank({text,current:null,history:[],images:[{mimeType:'image/png',data:photo.toString('base64')}]},
      layout(),[size],{session:'closed-body',deadline:Infinity,call:read});
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0].messages[0].content).not.toMatch(/supportHeightRatio|support=|отдельные опоры/iu);
    expect(outcome?.blocks[0].mounting).toBeUndefined();
    expect(outcome?.blocks[0].faces.map(face=>face.kind)).toEqual(['drawer','drawer','drawer']);
    const scene=compileScene(compileFastCasework({layout:outcome!,brief:text,depthDatum:'closed-panels'}).spec);
    expect(scene.bounds).toEqual({min:[0,72,0],max:[510,704,475]});
    expect(scene.solids??[]).toHaveLength(0);
    expect(scene.motions).toHaveLength(3);
    expect(new Set(scene.panels.filter(part=>part.role==='drawer-front').map(part=>Math.round(part.max[1]-part.min[1]))).size).toBe(3);
  });
});
