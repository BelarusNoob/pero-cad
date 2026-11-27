import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { applyConstructionReview } from '../src/construction-review.js';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { recoverCabinetAccessories, recoverMissingSeatedEdit } from '../src/photo-casework-accessories.js';
import { asCaseworkPhotoObservation, type PhotoDimensionPerception } from '../src/photo-dimension-perception.js';
import { compileScene } from '../src/scene.js';

type Cabinet = Extract<PhotoDimensionPerception,{kind:'cabinet'}>;
const size={width:620,height:760};
const image = async (fabric=true) => ({
  mimeType:'image/png' as const,
  data:(await sharp(Buffer.from('<svg width="620" height="760">' +
    '<rect width="620" height="760" fill="#ded2c6"/><rect x="38" y="25" width="361" height="651" fill="#aaa093"/>' +
    '<rect x="399" y="44" width="152" height="632" fill="#825e43"/>' +
    '<rect x="399" y="580" width="152" height="40" fill="'+(fabric?'#c0b6ae':'#825e43')+'"/>' +
    '<rect x="416" y="168" width="8" height="24" fill="#dfb488"/></svg>')).png().toBuffer()).toString('base64'),
});
const fixture = ():Cabinet => ({
  kind:'cabinet',subject:'Встроенный шкаф',sources:[{image:1,role:'appearance'}],
  overview:{image:1,pose:'front',framing:'full',quad:[[38,25],[551,25],[551,676],[38,676]]},
  anchors:[
    {id:'cushion',kind:'panel',image:1,relation:'on-product',plane:'parallel-offset',label:'Мягкое сиденье',
      basis:'Тканевая подушка над передней частью шкафа.',quad:[[401,574],[550,574],[550,624],[401,624]]},
    {id:'lining',kind:'panel',image:1,relation:'on-product',plane:'coplanar',label:'Задняя панель',
      basis:'Облицовка открытого отсека с крючком.',quad:[[401,45],[536,45],[536,411],[401,411]]},
  ],
  cabinet:{faces:[{kind:'door',bbox:[38,25,399,676],count:2,repeat:'x'},
    {kind:'open',bbox:[399,43,550,578]},
    {kind:'drawer',bbox:[399,621,551,676]}],
  accessories:[{id:'hooks',kind:'hooks',bbox:[412,154,522,211],count:1}]},
});
const accessory = (value:PhotoDimensionPerception,kind:string) =>
  value.kind==='cabinet'&&value.cabinet?.accessories?.find(part=>part.kind===kind);

function sparseFixture(){
  const observed=fixture();
  observed.subject='Шкаф с мягким сиденьем, крючками и подсвеченным проёмом';
  delete observed.anchors;
  observed.cabinet!.faces=observed.cabinet!.faces.filter(face=>face.kind!=='open');
  observed.cabinet!.accessories=[];
  observed.cabinet!.pockets=[{id:'glow',shape:'inset',opening:[398,433,549,496]}];
  return observed;
}

async function sparseImage(fabric=true,aperture=true){
  const svg='<svg width="620" height="760"><defs><linearGradient id="lit" x2="0" y2="1">'+
    '<stop stop-color="#dfb372"/><stop offset="1" stop-color="#5f422f"/></linearGradient></defs>'+
    '<path d="M0 0H620V760H0Z" fill="#ded2c6"/><path d="M38 25H399V676H38Z" fill="#aaa093"/>'+
    '<path d="M218 25H221V676H218Z" fill="#54483e"/><path d="M399 41H551V676H399Z" fill="#825e43"/>'+
    '<path d="M38 690H551V760H38Z" fill="#ae9d8d"/>'+
    (fabric?'<path d="M399 580H551V620H399Z" fill="#c0b6ae"/>':'')+
    (aperture?'<path d="M399 433H551V492H399Z" fill="url(#lit)"/><path d="M399 492H551V496H399Z" fill="#d5a770"/>':'')+
    '<path d="M424 162h7v30h-7zm43 0h7v30h-7zm43 0h7v30h-7zm-64 83h7v30h-7zm43 0h7v30h-7z" fill="#e8be87"/></svg>';
  return {mimeType:'image/png' as const,data:(await sharp(Buffer.from(svg)).png().toBuffer()).toString('base64')};
}

it('восстанавливает открытый отсек с двух кромок ткани и светового проёма, когда детали могли остаться лишь в описании',async()=>{
  const brief='Шкаф 1680 × 2300 × 530 мм, LED 3000 К.', original=sparseFixture(), pixels=await sparseImage();
  const observed=await recoverCabinetAccessories(original,[pixels],[size],brief);
  if(observed.kind!=='cabinet')throw Error('Нужен шкаф.');
  expect(observed.cabinet?.faces.filter(face=>face.kind==='open')).toHaveLength(1);
  expect(accessory(observed,'seat')?.bbox[1]).toBeCloseTo(580,-1);
  expect(observed.cabinet?.accessories?.filter(item=>item.kind==='hooks').map(item=>item.count)).toEqual([3,2]);
  const draft=asCaseworkPhotoObservation(observed,[size],brief)!;
  const ready=await refineFacadeLayout(draft,Buffer.from(pixels.data,'base64'),[],[],brief);
  const scene=compileScene(compileFastCasework({layout:ready,brief}).spec);
  expect(scene.solids?.filter(part=>part.role==='seat')).toHaveLength(1);
  expect(scene.solids?.filter(part=>part.role==='lighting')).toHaveLength(1);
  expect(scene.panels.filter(part=>part.name==='Задняя стенка кармана')).toHaveLength(1);
  expect(scene.solids?.filter(part=>part.name.startsWith('Крючок '))).toHaveLength(5);
  expect(original.cabinet?.accessories).toEqual([]);
});

it('ограничивает оптическое восстановление свободным пролётом с собственной тканью и подсветкой',async()=>{
  const brief='Шкаф по общему виду, LED 3000 К.';
  for(const [fabric,aperture] of [[false,true],[true,false]] as const){
    const original=sparseFixture();
    expect(await recoverCabinetAccessories(original,[await sparseImage(fabric,aperture)],[size],brief)).toBe(original);
  }
  const closed=sparseFixture(), unrelated=sparseFixture(), partial=sparseFixture();
  closed.cabinet!.faces.push({kind:'fixed',bbox:[399,41,551,575]});
  unrelated.subject='Отдельная лавка рядом со шкафом.';
  partial.overview.framing='partial';
  const pixels=await sparseImage();
  for(const candidate of [closed,unrelated,partial])expect(await recoverCabinetAccessories(candidate,[pixels],[size],brief)).toBe(candidate);
});

it('при восстановлении пропущенного отсека не заменяет сохранённые фасады и размеры корпуса',async()=>{
  const brief='Шкаф с мягким сиденьем и крючками, LED 3000 К.', observed=sparseFixture(), photo=await sparseImage();
  const layout=asCaseworkPhotoObservation(observed,[size],brief)!;
  const [block]=layout.blocks;
  block.dimensions={widthMm:1750,heightMm:2300,depthMm:570};
  const rawSeat: [number,number,number,number]=[399,577,550,622];
  layout.accessories.push({id:'marked-seat',kind:'seat',parentId:block.id,bbox:rawSeat.map((value,i)=>
    Math.round(value*1000/(i%2?size.height:size.width))) as typeof block.bbox});
  const fixed=await recoverMissingSeatedEdit(layout,Buffer.from(photo.data,'base64'),brief);
  expect(fixed?.blocks[0].dimensions).toEqual(block.dimensions);
  expect(fixed?.blocks[0].faces.filter(part=>part.kind!=='open')).toEqual(block.faces);
  expect(fixed?.accessories.filter(part=>part.kind==='light')).toHaveLength(1);
  expect(fixed?.accessories.filter(part=>part.kind==='hooks').map(part=>part.count)).toEqual([3,2]);
  expect(layout.blocks[0].faces.some(part=>part.kind==='open')).toBe(false);
});

describe('Привязка видимых ориентиров к конструкции шкафа',()=>{
  it.each(['quad','span'] as const)('по %s добавляет одно сиденье и опорную облицовку после проверки пикселей',async mode=>{
    const observation=fixture();
    if(mode==='span'){
      const anchor=observation.anchors![0];
      delete anchor.quad;
      anchor.span={axis:'width',from:[401,601],to:[550,601],projection:'front-parallel'};
    }
    const result=await recoverCabinetAccessories(observation,[await image()],[size]);
    const seat=accessory(result,'seat');
    expect(seat).toMatchObject({kind:'seat',bbox:[401,expect.any(Number),550,expect.any(Number)]});
    if(!seat)throw Error('Ожидается одно мягкое сиденье.');
    expect(Math.abs(seat.bbox[1]-580)).toBeLessThanOrEqual(3);
    expect(Math.abs(seat.bbox[3]-620)).toBeLessThanOrEqual(3);
    expect(accessory(result,'panel')).toMatchObject({ kind:'panel',bbox:[401,45,536,411] });
    expect(accessory(observation,'seat')).toBeUndefined();
    expect(await recoverCabinetAccessories(result,[await image()],[size])).toBe(result);
  });

  it('отклоняет соседнюю лавку, неподтверждённый снимок и подпись над однотонной пластью',async()=>{
    const photo=await image();
    const adjacent=fixture(), unknown=fixture(), blocked=fixture();
    adjacent.anchors![0].relation='adjacent';
    unknown.anchors![0].image=2;
    blocked.cabinet!.faces[1].kind='door';
    for(const candidate of [adjacent,unknown,blocked])
      expect(accessory(await recoverCabinetAccessories(candidate,[photo,photo],[size,size]),'seat')).toBeUndefined();
    expect(accessory(await recoverCabinetAccessories(fixture(),[await image(false)],[size]),'seat')).toBeUndefined();
    expect(accessory(await recoverCabinetAccessories(fixture(),[photo],[size],'Сделай этот шкаф без мягкого сиденья.'),'seat')).toBeUndefined();
  });

  it('принимает уточнённое сиденье непосредственно под отсеком, сохраняя исключение для отдельного предмета',()=>{
    const previous=fixture(), detail=fixture(), plan={features:['pocket' as const],regions:[],message:''};
    detail.cabinet!.accessories!.push({ id:'seat',kind:'seat',bbox:[401,580,550,620],projection:'flush' },
      { id:'unrelated',kind:'seat',bbox:[0,580,120,620] });
    const corrected=applyConstructionReview(previous,detail,plan,'');
    expect(corrected.cabinet?.accessories?.filter(item=>item.kind==='seat').map(item=>item.id)).toEqual(['seat']);
  });
});
