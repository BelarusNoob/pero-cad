import { expect, it } from 'vitest';
import { completesProfiledDrawerRow, frontalProfileFields, hasOtherFrontFields, profiledCaseworkTargetQuestion, selectProfiledCaseworkTarget } from '../src/casework-profile-target.js';
import type { FastPerception } from '../src/fast-perception.js';

type Block = FastPerception['blocks'][number];
const brief='Сделай подвесную тумбу с фрезерованным фасадом. Низ корпуса крепится к стене на высоте 780 мм.';
const cabinet=(id:string,left:number,drawers=2):Block=>({id,name:'Тумба',kind:'cabinet',bbox:[left,200,left+310,400],
  faces:[{kind:'drawer',bbox:[left+8,220,left+302,395],count:drawers,repeat:'x'}]});
const layout=(blocks:Block[]):FastPerception=>({blocks,visualImage:2,sources:[{image:1,role:'specification'},{image:2,role:'appearance'}],accessories:[]});

it('distinguishes the top and side of an oblique cabinet from fixed panels on its registered front',()=>{
  const block:Block={id:'cab',kind:'cabinet',bbox:[75,140,890,650],faces:[
    {kind:'drawer',count:2,repeat:'x',bbox:[185,280,720,510]},
    {kind:'fixed',basis:'Левый боковой торец корпуса',bbox:[76,267,163,615]},
    {kind:'fixed',surface:'top',bbox:[525,145,842,274]},
    {kind:'fixed',basis:'Неподвижная фронтальная панель',bbox:[633,264,738,448]},
  ],profiledFront:{image:1,regions:[[100,200,830,640]],ringEvidence:'rectified-image',
    facadeQuad:[[140,280],[760,190],[760,495],[140,590]],features:{kind:'drawers',count:2,arrangement:'x',
      relief:{rings:2,style:'stepped',corners:'square'},basis:'Два обработанных фасада измерены на одной плоскости.'}}};
  const size={width:1000,height:1000};
  expect(frontalProfileFields(block,size,'').faces).toEqual([block.faces[0],block.faces[3]]);
  expect(frontalProfileFields(block,size,'Отдельная неподвижная накладка у корпуса.')).toBe(block);
  const ambiguous:Block={...block,faces:[block.faces[0],{kind:'fixed',surface:'side',bbox:[230,335,360,415]}]};
  expect(frontalProfileFields(ambiguous,size,'')).toBe(ambiguous);
});

it('counts individually located fronts once when a member carries the total for the registered row',()=>{
  const block:Block={id:'bank',kind:'cabinet',bbox:[100,130,900,800],faces:[
    {kind:'drawer',surface:'front',count:3,repeat:'y',bbox:[102,252,367,799]},
    {kind:'drawer',surface:'front',bbox:[368,252,625,799]},
    {kind:'drawer',surface:'front',bbox:[626,252,898,799]},
    {kind:'fixed',surface:'top',bbox:[100,131,900,253]},
  ],profiledFront:{image:1,regions:[[100,130,900,800]],ringEvidence:'rectified-image',
    facadeQuad:[[100,250],[900,250],[900,800],[100,800]],features:{kind:'drawers',count:3,arrangement:'x',
      relief:{rings:2,style:'stepped',corners:'square'},basis:'Полный фронтальный ряд выпрямлен по его четырём углам.'}}};
  const size={width:1000,height:1000};
  const individual=frontalProfileFields(block,size,'Направляющие BLUM 3 комплекта.');
  expect(individual.faces.map(face=>[face.kind,face.count??1])).toEqual([['drawer',1],['drawer',1],['drawer',1]]);
  expect(frontalProfileFields(block,size,'Направляющие BLUM 5 комплектов.')).toBe(block);
  const ambiguous={...block,faces:[block.faces[0],block.faces[0],block.faces[2],block.faces[3]]};
  expect(frontalProfileFields(ambiguous,size,'Направляющие BLUM 3 комплекта.')).toBe(ambiguous);
});

it('выбирает подходящий корпус по фасадам, комплектам и монтажу, сохраняя исходные номера и владельцев',()=>{
  const target={...cabinet('target',450),dimensions:{sourceImage:2,widthMm:930},mounting:{support:'wall' as const,floorElevationMm:780}};
  const floor={...cabinet('floor',100,3),mounting:{support:'floor' as const}};
  const unrelated:Block={id:'other',name:'Фон',kind:'composition',bbox:[450,415,760,590],faces:[{kind:'fixed',bbox:[450,415,760,590]}]};
  const reading=layout([unrelated,floor,target]);
  reading.accessories=[{id:'inner',kind:'panel',parentId:target.id,bbox:[460,225,746,390]},
    {id:'light',kind:'light',parentId:'inner',bbox:[475,240,488,253]},
    {id:'outside',kind:'shelf',parentId:'other',bbox:[470,465,700,495]}];
  const selected=selectProfiledCaseworkTarget(reading,brief,brief+'\nНаправляющие скрытого монтажа — 2 комплекта.',brief);
  expect(selected).toMatchObject({visualImage:2,sources:reading.sources,blocks:[target]});
  expect(selected?.accessories.map(part=>part.id)).toEqual(['inner','light']);
  expect(reading.blocks).toHaveLength(3);
});

it('спрашивает о равных корпусах и принимает адресный ответ, сохраняя неподтверждённый выбор открытым',()=>{
  const left=cabinet('left',40),right=cabinet('right',450);
  const reading=layout([right,left]);
  expect(selectProfiledCaseworkTarget(reading,brief,brief,'Правильно.')).toBeUndefined();
  expect(profiledCaseworkTargetQuestion(reading)).toBe('У какого корпуса повторить фрезеровку — левого или правого?');
  expect(selectProfiledCaseworkTarget(reading,brief,brief,'Левую.')).toMatchObject({blocks:[left]});
  expect(selectProfiledCaseworkTarget(reading,'Сделай две тумбы.',brief,'Правую.')).toBeUndefined();
});

it('не выбирает по имени декоративную плоскость, если видимые подвижные поля принадлежат другому корпусу',()=>{
  const target={...cabinet('moving',80),name:undefined};
  const decorative:Block={id:'panel',name:'Тумба',kind:'composition',bbox:[450,200,780,400],faces:[{kind:'fixed',bbox:[450,200,780,400]}]};
  const reading=layout([decorative,target]);
  expect(selectProfiledCaseworkTarget(reading,brief,brief,brief)).toMatchObject({blocks:[target]});
});

it('связывает неподтверждённую панель с двумя независимыми фасадами на выпрямленной плоскости',()=>{
  const block:Block={id:'body',kind:'cabinet',bbox:[100,300,900,655],faces:[
    {kind:'drawer',bbox:[240,435,553,595],count:2,repeat:'x'},
    {kind:'fixed',bbox:[551,385,890,520]},
  ],profiledFront:{
    image:1,regions:[[160,120,710,380]],ringEvidence:'rectified-image',
    facadeQuad:[[192,224],[712,170],[712,316],[192,372]],
    features:{kind:'drawers',count:2,arrangement:'x',relief:{rings:3,style:'stepped',corners:'square'},
      basis:'На двух независимых фасадах повторяется фрезерованный профиль.'},
  }};
  const required='Подвесная тумба. Направляющие BLUM, 2 комплекта.';
  const image={width:800,height:600};
  expect(hasOtherFrontFields(block,'drawer')).toBe(true);
  expect(completesProfiledDrawerRow(block,image,required)).toBe(true);
  expect(completesProfiledDrawerRow(block,image,required+' Справа декоративная накладка.')).toBe(false);
  expect(completesProfiledDrawerRow({...block,faces:[block.faces[0],{kind:'fixed',bbox:[551,534,890,654]}]},image,required)).toBe(false);
  expect(completesProfiledDrawerRow({...block,profiledFront:{...block.profiledFront!,ringEvidence:'visual-reading'}},image,required)).toBe(false);
  expect(completesProfiledDrawerRow(block,image,'Подвесная тумба. Направляющие на выбор.')).toBe(false);
});
