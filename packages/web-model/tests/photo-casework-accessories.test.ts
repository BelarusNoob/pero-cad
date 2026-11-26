import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { applyConstructionReview } from '../src/construction-review.js';
import { recoverCabinetAccessories } from '../src/photo-casework-accessories.js';
import type { PhotoDimensionPerception } from '../src/photo-dimension-perception.js';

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
