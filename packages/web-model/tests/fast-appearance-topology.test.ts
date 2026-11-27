import { expect, it } from 'vitest';
import sharp from 'sharp';
import { completePhotographicCasework, fitConnectedFixedBank, fitFixedBand, normalizePhotoFacadeLeaves, normalizePhotoOpenings, registerGroupedFrontBand, registerRequestedFixedBank,
  photographDoorProfiles, readContinuousDoorPair, refineDoorAboveOpening, type TopologyBox, type TopologyRaster } from '../src/fast-appearance-topology.js';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import { drawerTopSketchNote } from '../src/construction-evidence.js';
import { caseworkObservationNotes, textCaseworkLayout } from '../src/dimension-casework.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { compileScene } from '../src/scene.js';
import { asCaseworkPhotoObservation, readPhotoDimensions } from '../src/photo-dimension-perception.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { SourceNote } from '../src/reference-context.js';

const width=440,height=800;
const box = (left:number,top:number,right:number,bottom:number):TopologyBox => [left,top,right,bottom].map((v,i)=>
  Math.round(v*1000/(i%2?height:width))) as TopologyBox;
const fillCard:SourceNote={image:2,role:'specification',transcribed:true,subject:'Карточка',
  requirements:['Внутреннее наполнение: открытая ниша и обувная полка.'],layout:[],measured:[],uncertainty:[]};
function fixture() {
  const data=Buffer.alloc(width*height*3);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    let v=214;
    if(x>=40&&x<360&&y>=40&&y<750){
      if(x<218) v=(Math.abs(x-128)<=1||Math.abs(y-185)<=1)?51:177;
      else if(y<185)v=179;
      else if(y<540)v=113;
      else if(y<657)v=[540,579,618].some(mark=>Math.abs(y-mark)<=1)?45:193;
      else if(Math.abs(y-704)<3)v=214;
      else v=y<704?102:91;
    }
    const i=(y*width+x)*3;
    data[i]=v;data[i+1]=v;data[i+2]=v;
  }
  const layout:FastPerception={visualImage:1,sources:[{role:'appearance',image:1}],blocks:[{id:'shell',kind:'cabinet',bbox:box(40,40,360,750),faces:[
    {kind:'door',bbox:box(40,40,218,750),count:4,repeat:'y'},
    {kind:'open',bbox:box(218,185,360,540)},
    {kind:'drawer',bbox:box(218,540,360,657),count:3,repeat:'y',pull:{kind:'recessed',milling:'edge-open',openEdge:'top',basis:drawerTopSketchNote}},
    {kind:'open',bbox:box(218,657,360,750)},
  ]}],accessories:[{id:'deck',parentId:'shell',kind:'shelf',use:'shoe',bbox:box(218,690,360,695)}]};
  return {layout,p:{data,width,height}};
}

function opaqueFields(pulls:'none'|'left'|'pair', joint=true) {
  const {layout,p}=fixture(), [block]=layout.blocks;
  block.faces.splice(0,1,
    {kind:'fixed',bbox:box(40,40,126,750),basis:'Левый глухой фасад.'},
    {kind:'fixed',bbox:box(130,40,218,750),basis:'Правый непрозрачный фасад.'},
    {kind:'fixed',bbox:box(218,40,360,185),basis:'Глухой фасад над нишей.'});
  const paint=(l:number,t:number,r:number,b:number,value:number)=>{
    for(let y=t;y<b;y++)p.data.fill(value,(y*width+l)*3,(y*width+r)*3);
  };
  paint(217,42,221,185,47);paint(357,42,360,185,47);paint(218,40,360,46,47);
  if(!joint)paint(126,188,131,710,177);
  if(pulls!=='none'){
    paint(120,422,123,741,113);paint(123,422,126,741,236);
  }
  if(pulls==='pair'){
    paint(130,422,133,741,234);paint(133,422,136,741,112);
  }
  return {layout,p};
}

function splitDoorFields(pulls:'none'|'left'|'pair'='pair', join=true) {
  const {layout,p}=opaqueFields(pulls,join),[block]=layout.blocks;
  block.faces.splice(0,3,...([
    [40,40,126,185],[130,40,218,185],[218,40,360,185],
    [40,185,126,419],[42,423,126,750],[130,185,218,422],[130,425,218,750]
  ] as const).map(([l,t,r,b]):FastPerception['blocks'][number]['faces'][number]=>({kind:'door',bbox:box(l,t,r,b)})));
  block.faces[6].pull={kind:'recessed',milling:'uncertain',sameFinish:true,bbox:box(130,425,134,747)};
  return {layout,p,block};
}

it('соединяет разделённые отметкой ручки полотна по парному профилю и непрерывным полям',()=>{
  const {layout,block,p}=splitDoorFields();
  const top=block.faces.slice(0,3);
  block.faces.reverse();
  const pair=readContinuousDoorPair(block,p,'Шкаф по фото.');
  expect(pair?.before).toHaveLength(4);
  expect(pair?.after.map(face=>face.bbox)).toEqual([box(40,185,126,750),box(130,185,218,750)]);
  expect(pair?.after.every(face=>face.pull?.kind==='bar'&&face.pull.form==='projecting'&&face.pull.sameFinish)).toBe(true);
  completePhotographicCasework(layout,p,'Шкаф по фото.',[fillCard]);
  expect(block.faces.filter(face=>face.kind==='door')).toHaveLength(5);
  expect(block.faces.filter(face=>face.kind==='door'&&face.pull?.kind==='bar')).toHaveLength(2);
  expect(top.every(face=>block.faces.includes(face))).toBe(true);
});

it('та же оптика разрешает сведённые в две вертикальные группы непрерывные полотна',()=>{
  const {layout,block,p}=splitDoorFields();
  block.faces.splice(3,4,
    {kind:'door',bbox:box(40,185,126,750),count:2,repeat:'y'},
    {kind:'door',bbox:box(130,185,218,750),count:2,repeat:'y'});
  expect(readContinuousDoorPair(block,p,'Шкаф по фото.')?.after).toHaveLength(2);
  completePhotographicCasework(layout,p,'Шкаф по фото.',[fillCard]);
  expect(block.faces.filter(face=>face.kind==='door'&&face.pull?.kind==='bar')).toHaveLength(2);
  expect(block.faces.filter(face=>face.kind==='door')).toHaveLength(5);
});

it('сохраняет реальные горизонтальные кромки, одиночную ручку и подписанную раскладку створок',()=>{
  const separated=splitDoorFields();
  for(let y=420;y<=423;y++)separated.p.data.fill(49,(y*width+46)*3,(y*width+210)*3);
  expect(readContinuousDoorPair(separated.block,separated.p,'Шкаф по фото.')).toBeUndefined();
  const single=splitDoorFields('left');
  expect(readContinuousDoorPair(single.block,single.p,'Шкаф по фото.')).toBeUndefined();
  const noJoint=splitDoorFields('pair',false);
  expect(readContinuousDoorPair(noJoint.block,noJoint.p,'Шкаф по фото.')).toBeUndefined();
  const specified=splitDoorFields();
  expect(readContinuousDoorPair(specified.block,specified.p,'В каждой колонне створки одна над другой.')).toBeUndefined();
  completePhotographicCasework(specified.layout,specified.p,'Ровно семь распашных дверей.',[fillCard]);
  expect(specified.block.faces.filter(face=>face.kind==='door')).toHaveLength(7);
  const machined=splitDoorFields();
  Object.assign(machined.block.faces[6].pull!,{milling:'face-groove',evidence:'brief'});
  expect(readContinuousDoorPair(machined.block,machined.p,'Шкаф по фото.')).toBeUndefined();
});

it('восстанавливает движение непрозрачных полотен по двум ручкам и независимому непрерывному стыку',()=>{
  const {layout,p}=opaqueFields('pair'),[block]=layout.blocks;
  const card={...fillCard,requirements:[...fillCard.requirements,'Глухие верхние фасады.']};
  completePhotographicCasework(layout,p,'Шкаф с глухими фасадами по исходному виду.',[card]);
  const doors=block.faces.filter(f=>f.kind==='door');
  expect(doors).toHaveLength(5);
  expect(doors.filter(f=>f.pull?.sameFinish&&f.pull.bbox)).toHaveLength(2);
  expect(block.faces.filter(f=>f.kind==='fixed')).toHaveLength(3);
  expect(layout.accessories.filter(part=>part.kind==='shelf'&&part.use==='shoe')).toHaveLength(1);
  expect(block.faces.some(f=>f.kind==='drawer')).toBe(false);
});

it('сохраняет высокий декоративный экран, следы без стыка и статичную соседнюю панель за одиночной ручкой',()=>{
  const blank=opaqueFields('none');
  completePhotographicCasework(blank.layout,blank.p,'Экран закрывает полость.',[]);
  expect(blank.layout.blocks[0].faces.some(f=>f.kind==='door')).toBe(false);
  const noJoint=opaqueFields('pair',false);
  completePhotographicCasework(noJoint.layout,noJoint.p,'Передняя облицовка по фото.',[]);
  expect(noJoint.layout.blocks[0].faces.some(f=>f.kind==='door')).toBe(false);
  const single=opaqueFields('left');
  const left=single.layout.blocks[0].faces[0], right=single.layout.blocks[0].faces[1];
  left.kind='door';
  completePhotographicCasework(single.layout,single.p,'Шкаф по фото.',[]);
  expect(right.kind).toBe('fixed');
  expect(right.pull).toBeUndefined();
});

it('уважает явно заданную неподвижную отделку и подписанное число створок',()=>{
  const immobile=opaqueFields('pair');
  completePhotographicCasework(immobile.layout,immobile.p,'Слева неподвижные декоративные панели. Дверей не нужно.',[]);
  expect(immobile.layout.blocks[0].faces.some(f=>f.kind==='door')).toBe(false);
  const upper=opaqueFields('pair');
  upper.layout.blocks[0].faces[2].basis='Верхняя неподвижная фальшпанель над нишей.';
  completePhotographicCasework(upper.layout,upper.p,'Шкаф по фото.',[]);
  expect(upper.layout.blocks[0].faces.filter(f=>f.kind==='door')).toHaveLength(4);
  expect(upper.layout.blocks[0].faces.some(f=>f.kind==='fixed'&&f.basis?.includes('фальшпанель над нишей'))).toBe(true);
  const signed=opaqueFields('pair');
  completePhotographicCasework(signed.layout,signed.p,'Шкаф. Ровно две глухие распашные створки.',[]);
  expect(signed.layout.blocks[0].faces.filter(f=>f.kind==='door')).toHaveLength(2);
  const closed=opaqueFields('pair');closed.layout.confirmedCounts={doors:0};
  completePhotographicCasework(closed.layout,closed.p,'Шкаф по фото.',[]);
  expect(closed.layout.blocks[0].faces.some(f=>f.kind==='door')).toBe(false);
});

it('сохраняет число непрозрачных распашных створок в текстовом запросе',()=>{
  const brief='Шкаф 1100 × 2200 × 520 мм. Три глухие распашные створки. Одна полка.';
  const layout=textCaseworkLayout(brief)!;
  expect(layout.blocks[0].faces).toEqual([expect.objectContaining({kind:'door',count:3})]);
  const scene=compileScene(compileFastCasework({layout,brief}).spec);
  expect(scene.motions?.filter(motion=>motion.kind==='door')).toHaveLength(3);
  const withoutDoors='Шкаф без дверей 1100 × 2200 × 520 мм.';
  const open=compileScene(compileFastCasework({layout:textCaseworkLayout(withoutDoors)!,brief:withoutDoors}).spec);
  expect(open.motions?.filter(motion=>motion.kind==='door')??[]).toHaveLength(0);
});

it('восстанавливает отдельную сетку створок, неподвижные полосы и одну полку из сжатой разметки',()=>{
  const {layout,p}=fixture();
  completePhotographicCasework(layout,p,'Шкаф по исходному виду.',[]);
  expect(layout.blocks[0].faces.filter(face=>face.kind==='door')).toHaveLength(5);
  expect(layout.blocks[0].faces.filter(face=>face.kind==='fixed')).toHaveLength(3);
  expect(layout.blocks[0].faces.some(face=>face.kind==='drawer')).toBe(false);
  expect(layout.blocks[0].faces.filter(face=>face.kind==='open')).toHaveLength(3);
  expect(layout.accessories.filter(part=>part.use==='shoe')).toHaveLength(1);
  const deck=layout.accessories.find(part=>part.use==='shoe')!.bbox;
  expect(Math.abs((deck[1]+deck[3])/2-box(218,704,360,707)[1])).toBeLessThan(8);
  const notes=caseworkObservationNotes(layout,{kind:'other',subject:'Шкаф',sources:[{image:1,role:'appearance'}],constructionUncertainty:[drawerTopSketchNote]});
  expect(notes).not.toContain(drawerTopSketchNote);
  expect(notes.join(' ')).toContain('приняты для эскиза как неподвижные панели');
});

it('даёт пять тех же створок при индивидуальной разметке, двух рядах, двух колоннах и заголовке с детьми',()=>{
  const one=fixture();
  const individuals:FastPerception['blocks'][number]['faces']=[
    {kind:'door',bbox:box(40,40,128,185)},{kind:'door',bbox:box(128,40,218,185)},
    {kind:'door',bbox:box(40,185,128,750)},{kind:'door',bbox:box(128,185,218,750)},
  ];
  const horizontal:typeof individuals=[{kind:'door',bbox:box(40,40,218,185),count:2,repeat:'x'},
    {kind:'door',bbox:box(40,185,218,750),count:2,repeat:'x'}];
  const vertical:typeof individuals=[{kind:'door',bbox:box(40,40,128,750),count:2,repeat:'y'},
    {kind:'door',bbox:box(128,40,218,750),count:2,repeat:'y'}];
  const grid=one.layout.blocks[0].faces[0];
  const variants=[individuals,horizontal,vertical,[grid], [{...grid,repeat:undefined}], [grid,...horizontal,...individuals]];
  const observed=variants.flatMap(group=>[group,[...group].reverse()].map(faces=>{
    const layout=structuredClone(one.layout), block=layout.blocks[0];
    block.faces=[...structuredClone(faces),...block.faces.slice(1)];
    completePhotographicCasework(layout,one.p,'Шкаф по исходному виду.',[]);
    const leaves=block.faces.filter(f=>f.kind==='door').sort((a,b)=>a.bbox[1]-b.bbox[1]||a.bbox[0]-b.bbox[0]);
    expect(leaves.every(f=>f.count===undefined&&!f.pull)).toBe(true);
    expect(leaves).toHaveLength(5);
    return leaves.map(f=>f.bbox);
  }));
  for(const candidate of observed){
    const byRowAndColumn=(a:TopologyBox,b:TopologyBox)=>Number(a[1]>=350)-Number(b[1]>=350)||a[0]-b[0];
    const order=[...candidate].sort(byRowAndColumn);
    const expected=[...observed[0]].sort(byRowAndColumn);
    order.forEach((bounds,i)=>bounds.forEach((pos,j)=>expect(Math.abs(pos-expected[i][j])).toBeLessThan(8)));
  }
});

it.each([undefined,'x','y'] as const)('пересчитывает оценочную группу по двум сквозным осям, даже если repeat = %s', repeat=>{
  const {layout,p}=fixture(), [base]=layout.blocks;
  const group={...base.faces[0],count:2,repeat};
  const physical={...structuredClone(base),faces:[structuredClone(group)]};
  normalizePhotoFacadeLeaves(physical,p,'Шкаф по приложенному фото.');
  expect(physical.faces).toHaveLength(4);
  expect(physical.faces.every(face=>face.kind==='door'&&face.count===undefined)).toBe(true);
  const signed={...structuredClone(base),faces:[structuredClone(group)]};
  normalizePhotoFacadeLeaves(signed,p,'В шкафу ровно 2 дверцы.');
  expect(signed.faces.reduce((n,face)=>n+(face.count??1),0)).toBe(2);
  base.faces[0]=group;
  completePhotographicCasework(layout,p,'Шкаф по фото.',[{...fillCard,requirements:['Количество дверей: 2.']}]);
  expect(base.faces.reduce((n,face)=>n+(face.kind==='door'?face.count??1:0),0)).toBe(2);
});

it('не делит две створки по горизонтальной выборке, проходящей только на одной стороне',()=>{
  const {layout,p}=fixture(), [block]=layout.blocks;
  block.faces=[{...block.faces[0],count:2,repeat:'x'}];
  // A dark line across part of the bank can be a surface groove. The other leaf has no matching edge.
  for(let y=184;y<=186;y++)p.data.fill(177,(y*width+168)*3,(y*width+218)*3);
  normalizePhotoFacadeLeaves(block,p,'Шкаф по фотографии.');
  expect(block.faces.reduce((n,face)=>n+(face.count??1),0)).toBe(2);
});

it('локализует один наблюдаемый захват без тиражирования и сохраняет явно заданную общую операцию',()=>{
  const {layout,p}=fixture(), block=layout.blocks[0];
  const group:FastPerception['blocks'][number]['faces'][number]={kind:'door',bbox:box(40,185,218,750),count:2,repeat:'x',
    pull:{kind:'bar',form:'projecting',bbox:box(108,400,120,650)}};
  block.faces=[structuredClone(group)];
  normalizePhotoFacadeLeaves(block,p,'');
  expect(block.faces).toHaveLength(2);
  expect(block.faces.map(f=>f.pull?.bbox)).toEqual([box(108,400,120,650),undefined]);
  const unrelated=structuredClone(group);
  unrelated.pull={kind:'bar',form:'projecting'};block.faces=[unrelated];
  normalizePhotoFacadeLeaves(block,p,'');
  expect(block.faces.every(f=>f.pull===undefined)).toBe(true);

  const written={...group,repeat:'y' as const,pull:{kind:'recessed' as const,milling:'edge-open' as const,evidence:'brief' as const}};
  block.faces=[structuredClone(written)];
  normalizePhotoFacadeLeaves(block,p,'Две дверцы одна над другой. Захваты фрезерованные.');
  expect(block.faces).toEqual([written]);
});

it('проверяет рамку каждой верхней створки независимо от наиболее сильного нижнего шва',()=>{
  const {layout,p}=fixture(), block=layout.blocks[0];
  const upper=box(218,40,360,185);
  block.faces.push({kind:'open',bbox:upper,basis:'верхняя ниша по первой разметке'});
  for(let y=43;y<185;y++)for(let x=218;x<360;x++){
    if(y<46||x<221||x>=357){const pos=(y*width+x)*3;p.data.fill(75,pos,pos+3);}
  }
  const explicit=structuredClone(layout);
  completePhotographicCasework(layout,p,'Шкаф по фото.',[]);
  expect(block.faces.filter(f=>f.kind==='door')).toHaveLength(5);
  expect(block.faces.some(f=>f.kind==='door'&&f.bbox[0]===upper[0])).toBe(true);
  completePhotographicCasework(explicit,p,'Верхняя открытая ниша справа.',[]);
  expect(explicit.blocks[0].faces.find(f=>f.basis==='верхняя ниша по первой разметке')).toMatchObject({kind:'open',bbox:upper});
});

it('совмещает нижнюю кромку верхней створки с открытым проёмом при перекрытии соседних рамок',()=>{
  const {layout,p}=fixture(), [block]=layout.blocks;
  const niche=block.faces[1];
  niche.bbox=box(218,173,360,540);
  block.faces.push({kind:'fixed',bbox:box(218,40,360,176)});
  for(let y=43;y<185;y++)for(let x=218;x<360;x++){
    if(y<46||x<221||x>=357){const pos=(y*width+x)*3;p.data.fill(75,pos,pos+3);}
  }
  completePhotographicCasework(layout,p,'Шкаф по фото.',[]);
  const door=block.faces.find(face=>face.kind==='door'&&face.bbox[0]===niche.bbox[0]);
  expect(door).toBeDefined();
  expect(door?.bbox[3]).toBe(niche.bbox[1]);
  expect(Math.abs(niche.bbox[1]*height/1000-185)).toBeLessThan(5);
});

function overlappingUpperRow() {
  const {layout,p}=fixture(), [block]=layout.blocks;
  type Face=typeof block.faces[number];
  const leaves:Face[]=[{kind:'door',bbox:box(40,40,128,750)},{kind:'door',bbox:box(128,40,218,750)}];
  const header:Face={kind:'fixed',bbox:box(40,40,218,185),basis:'Сверху закрытые панели, механизм не установлен по фото.'};
  const parts:Face[]=leaves.map(leaf=>({...header,bbox:[leaf.bbox[0],header.bbox[1],leaf.bbox[2],header.bbox[3]]}));
  block.faces.splice(0,1,...leaves);
  for(let y=40;y<750;y++)p.data.fill(47,(y*width+217)*3,(y*width+220)*3);
  return {layout,p,header,parts};
}

it('находит отдельные створки в уже отмеченном верхнем ряду в тех же пролётах',()=>{
  const {layout,p,header,parts}=overlappingUpperRow();
  for(const faceList of [[header],[{...header,count:2}],[{...header,count:2,repeat:'x' as const}],parts,
    [header,...parts],[header,...parts.map(pane=>({...pane,kind:'door' as const}))]]){
    const result=structuredClone(layout),[block]=result.blocks;
    block.faces.push(...structuredClone(faceList));
    completePhotographicCasework(result,p,'Повтори конструкцию по фото.',[]);
    const lane=block.faces.filter(face=>face.bbox[0]<header.bbox[2]&&face.bbox[2]<=header.bbox[2]+4);
    const upper=lane.filter(face=>face.bbox[1]<header.bbox[3]-20), lower=lane.filter(face=>!upper.includes(face));
    expect(upper).toHaveLength(2);
    expect(lower).toHaveLength(2);
    expect(lane.every(face=>face.kind==='door'&&(face.count??1)===1)).toBe(true);
    expect(upper.every(leaf=>Math.abs(leaf.bbox[3]-header.bbox[3])<=4)).toBe(true);
  }
});

it('оставляет глухой верх без продолженного шва или при явной накладке либо имитации шва',()=>{
  const {layout,p,header}=overlappingUpperRow();
  layout.blocks[0].faces.push(header);
  const noTopSeam={...p,data:Buffer.from(p.data)};
  for(let y=40;y<181;y++)noTopSeam.data.fill(177,(y*width+125)*3,(y*width+132)*3);
  const controls=[
    {raster:noTopSeam,text:'Повтори конструкцию по фото.',notes:[]},
    {raster:p,text:'Верхний ярус — неподвижные декоративные накладки.',notes:[]},
    {raster:p,text:'Верхняя линия имитирует горизонтальный шов на цельных фасадах.',notes:[]},
    {raster:p,text:'Собери шкаф по приложенному виду.',notes:[{...fillCard,requirements:['Неподвижные глухие верхние панели.']}]},
  ];
  for(const {raster,text,notes} of controls){
    const result=structuredClone(layout);
    completePhotographicCasework(result,raster,text,notes);
    const left=result.blocks[0].faces.filter(face=>face.bbox[0]<header.bbox[2]&&face.bbox[2]<=header.bbox[2]+4);
    expect(left.filter(face=>face.kind==='door'),text).toHaveLength(2);
    expect(left.some(face=>face.kind==='fixed'),text).toBe(true);
  }
});

it('уточняет короткие рамки по единственному видимому стыку без дублирования верхних створок',()=>{
  const {layout,p,parts}=overlappingUpperRow(), [block]=layout.blocks;
  for (const leaf of block.faces.filter(face=>face.kind==='door')) leaf.bbox[1]=box(0,185,1,750)[1];
  for(const part of parts) {
    part.bbox[3]=box(0,40,1,148)[3];
    block.faces.push(part);
  }
  completePhotographicCasework(layout,p,'Повтори шкаф по фото.',[]);
  const left=block.faces.filter(face=>face.bbox[2]<=box(40,40,218,750)[2]+4);
  expect(left.map(face=>face.kind)).toEqual(['door','door','door','door']);
  const upper=left.filter(face=>face.bbox[1]<box(40,120,218,750)[1]);
  expect(upper).toHaveLength(2);
  expect(upper.every(face=>Math.abs(face.bbox[3]*height/1000-185)<5)).toBe(true);
});

it('отличает повторное наблюдение нижней части двери от второй створки по стыку на исходнике',()=>{
  const {layout,p}=overlappingUpperRow();
  const [block]=layout.blocks;
  const original=block.faces.find(face=>face.bbox[0]===box(40,40,128,750)[0])!;
  const fragment={...original,bbox:box(40,360,128,750)};
  block.faces.push(fragment);
  const split=structuredClone(block), signed=structuredClone(block), actualJoin={...p,data:Buffer.from(p.data)};
  for(let y=358;y<=362;y++) actualJoin.data.fill(34,(y*width+40)*3,(y*width+128)*3);
  normalizePhotoFacadeLeaves(block,p,'');
  expect(block.faces).not.toContain(fragment);
  normalizePhotoFacadeLeaves(split,actualJoin,'');
  expect(split.faces.some(face=>face.bbox[1]===fragment.bbox[1])).toBe(true);
  normalizePhotoFacadeLeaves(signed,p,'',signed.faces.filter(f=>f.kind==='door').length);
  expect(signed.faces.some(face=>face.bbox[1]===fragment.bbox[1])).toBe(true);
});

it('пересчитывает перекрывающиеся наблюдения створок после совмещения с границей ниши',async()=>{
  const {layout,p}=fixture(), [block]=layout.blocks;
  block.faces.splice(0,1,
    {kind:'door',bbox:box(40,40,128,396),count:2,repeat:'y'},
    {kind:'door',bbox:box(40,185,218,750),count:2,repeat:'y'});
  const image=await sharp(p.data,{raw:{width,height,channels:3}}).png().toBuffer();
  const result=await refineFacadeLayout(layout,image,[],[], 'Повтори шкаф по фотографии.');
  const doors=result.blocks[0].faces.filter(f=>f.kind==='door'&&f.bbox[2]<=box(40,40,218,750)[2]+4);
  expect(doors).toHaveLength(4);
  const near=(value:number,y:number)=>Math.abs(value*height/1000-y)<6;
  expect(doors.filter(f=>near(f.bbox[1],40)&&near(f.bbox[3],185))).toHaveLength(2);
  expect(doors.filter(f=>near(f.bbox[1],185)&&near(f.bbox[3],750))).toHaveLength(2);
});

it('сводит сгруппированные и отдельные неподвижные полосы к одним видимым горизонтальным границам',()=>{
  const seed=fixture(), capture=(grouped:boolean)=>{
    const layout=structuredClone(seed.layout), [block]=layout.blocks;
    block.faces.splice(2,1,...(grouped?[{kind:'fixed' as const,bbox:box(218,540,360,657),count:3,repeat:'y' as const}]:[
      {kind:'fixed' as const,bbox:box(218,542,360,574)},
      {kind:'fixed' as const,bbox:box(219,574,359,614)},
      {kind:'fixed' as const,bbox:box(218,614,360,659)},
    ]));
    completePhotographicCasework(layout,seed.p,'Шкаф по фото.',[]);
    return block.faces.filter(f=>f.kind==='fixed').sort((a,b)=>a.bbox[1]-b.bbox[1]).map(f=>[f.bbox[1],f.bbox[3]]);
  };
  const asGroup=capture(true), asParts=capture(false);
  expect(asGroup).toHaveLength(3);
  expect(asParts).toEqual(asGroup);
});

it('считает каждую видимую декоративную панель, если разметка объединила соседние полосы',()=>{
  const {layout,p}=fixture(), block=layout.blocks[0];
  block.faces.splice(2,1,{kind:'drawer',bbox:box(218,540,360,596)}, {kind:'drawer',bbox:box(218,596,360,657)});
  completePhotographicCasework(layout,p,'Шкаф по фото.',[]);
  expect(block.faces.filter(f=>f.kind==='fixed')).toHaveLength(3);
  expect(block.faces.some(f=>f.kind==='drawer')).toBe(false);
});

it('относит число к перечисленному ряду, если область первой подписи охватывает только один фасад',()=>{
  const {layout,p}=fixture(), block=layout.blocks[0];
  block.faces.splice(2,1,{kind:'drawer',count:3,repeat:'y',bbox:box(218,537,360,578)},
    {kind:'drawer',bbox:box(218,579,360,617)}, {kind:'drawer',bbox:box(218,618,360,658)});
  completePhotographicCasework(layout,p,'Открытая ниша и обувная полка.',[fillCard]);
  const panels=block.faces.filter(face=>face.kind==='fixed');
  expect(panels).toHaveLength(3);
  expect(panels.every(face=>(face.count??1)===1)).toBe(true);
  expect(panels.map(face=>Math.round(face.bbox[1]*height/1000))).toEqual([540,579,618]);
});

it('не сокращает отделочные панели при дополнительных настоящих швах в самом пролёте',()=>{
  const {layout,p}=fixture(), block=layout.blocks[0];
  const faces=[537,554,567,579,618].map((top,i,values):typeof block.faces[number]=>({
    kind:'fixed',bbox:box(218,top,360,values[i+1]??657),
  }));
  block.faces.splice(2,1,...faces);
  for(const mark of [554,567])for(let y=mark-1;y<=mark+1;y++)p.data.fill(39,(y*width+218)*3,(y*width+360)*3);
  expect(registerRequestedFixedBank(block,faces,3,p)).toBeUndefined();
});

it('находит все поля между открытыми отсеками, когда число дано только на узкой части первого фасада',()=>{
  const {layout,p}=fixture(), block=layout.blocks[0];
  const group=block.faces[2];
  group.bbox=box(218,541,360,578);
  delete group.repeat;
  expect(registerGroupedFrontBand(block,group,p)?.after.map(face=>Math.round(face.bbox[1]*height/1000))).toEqual([540,579,618]);
  group.pull={kind:'bar',form:'projecting',evidence:'brief',basis:'У каждого задана отдельная накладная ручка.'};
  expect(registerGroupedFrontBand(block,group,p)).toBeUndefined();
});

it('дочитывает укороченный разметкой ряд между двумя отсеками только при видимых швах и самостоятельной полке',()=>{
  const {layout,p}=fixture();
  const [block]=layout.blocks;
  const short=box(218,535,360,590);
  block.faces.find(face=>face.kind==='drawer')!.bbox=short;
  block.faces.at(-1)!.bbox=box(218,646,360,750);
  const unproved=structuredClone(layout), withMechanism=structuredClone(layout), occupied=structuredClone(layout);
  completePhotographicCasework(layout,p,'Шкаф по фото.',[fillCard]);
  const bands=block.faces.filter(face=>face.kind==='fixed').sort((a,b)=>a.bbox[1]-b.bbox[1]);
  expect(bands).toHaveLength(3);
  for(const [index,seam] of [579,618,657].entries())
    expect(Math.abs(bands[index].bbox[3]*height/1000-seam)).toBeLessThan(4);
  expect(layout.accessories.filter(part=>part.use==='shoe')).toHaveLength(1);
  expect(layout.confirmedCounts?.drawers).toBe(0);

  const withoutShelf={...p,data:Buffer.from(p.data)};
  for(let y=680;y<720;y++)withoutShelf.data.fill(103,(y*width+218)*3,(y*width+360)*3);
  completePhotographicCasework(unproved,withoutShelf,'Шкаф по фото.',[fillCard]);
  completePhotographicCasework(withMechanism,p,'Шкаф с 3 выдвижными ящиками.',[fillCard]);
  occupied.blocks[0].faces.push({kind:'door',bbox:box(218,600,360,638)});
  completePhotographicCasework(occupied,p,'Шкаф по фото.',[fillCard]);
  for(const candidate of [unproved,withMechanism,occupied])
    expect(candidate.blocks[0].faces.find(face=>face.kind==='drawer')?.bbox).toEqual(short);
});

function missingLowerShoeBay() {
  const {layout,p}=fixture(), [block]=layout.blocks;
  const ends=[540,579,618,652];
  block.faces.splice(2,2,...ends.slice(1).map((end,i):typeof block.faces[number]=>({kind:'drawer',bbox:box(218,ends[i],360,end),
    finish:'board-wood-light-preview-16'})));
  layout.accessories.push({id:'second-deck-mark',kind:'shelf',use:'shoe',parentId:block.id,bbox:box(218,716,361,720)});
  return {layout,p,block};
}

it('восстанавливает пропущенный нижний пролёт с одной полкой в стойках и точным корпусом',()=>{
  const {layout,p,block}=missingLowerShoeBay();
  const brief='Шкаф размером 1120 × 2390 × 520 мм по общему виду.';
  completePhotographicCasework(layout,p,brief,[fillCard]);
  const lower=block.faces.filter(face=>face.kind==='open'&&face.openingCell).sort((a,b)=>a.bbox[1]-b.bbox[1]);
  expect(lower).toHaveLength(2);
  expect(block.faces.filter(face=>face.kind==='fixed')).toHaveLength(3);
  expect(Math.abs(lower[0].bbox[3]*p.height/1000-704)).toBeLessThan(3);
  expect(lower[1].bbox[1]).toBe(lower[0].bbox[3]);
  expect(layout.accessories.filter(part=>part.use==='shoe')).toHaveLength(1);
  const scene=compileScene(compileFastCasework({layout,brief,notes:[fillCard]}).spec);
  expect(scene.bounds.max[0]-scene.bounds.min[0]).toBeCloseTo(1120,1);
  const deck=scene.panels.filter(part=>part.name.includes('Обувная полка'));
  expect(deck).toHaveLength(1);
  expect(deck[0].max[0]).toBeLessThan(scene.bounds.max[0]);
  expect(scene.panels.some(part=>part.name==='Настенная полка')).toBe(false);
  expect(scene.motions?.filter(motion=>motion.kind==='drawer')??[]).toHaveLength(0);
});

it('оставляет подписанные ящики и восстанавливает полку только в свободной нижней зоне',()=>{
  const {layout,p,block}=missingLowerShoeBay();
  completePhotographicCasework(layout,p,'Шкаф с 3 выдвижными ящиками.',[fillCard]);
  expect(block.faces.filter(face=>face.kind==='drawer')).toHaveLength(3);
  expect(block.faces.filter(face=>face.kind==='open'&&face.openingCell)).toHaveLength(2);
  expect(layout.accessories.filter(part=>part.use==='shoe')).toHaveLength(1);
});

it.each(['паз','занято','проектная полка','два настила'] as const)('не додумывает отсутствующую обувную секцию при признаке %s',kind=>{
  const {layout,p,block}=missingLowerShoeBay();
  let brief='Шкаф по общему виду.';
  if(kind==='паз')for(let y=700;y<710;y++)p.data.fill(y>=702&&y<707?42:96,(y*width+218)*3,(y*width+360)*3);
  if(kind==='занято')block.faces.push({kind:'door',bbox:box(218,657,360,750),pull:{kind:'bar',evidence:'brief'}});
  if(kind==='проектная полка')Object.assign(layout.accessories[1],{depthMm:180,projection:'projecting'});
  if(kind==='два настила')brief+=' Внизу две обувные полки.';
  completePhotographicCasework(layout,p,brief,[fillCard]);
  expect(block.faces.filter(face=>face.kind==='open'&&face.openingCell)).toHaveLength(0);
  expect(layout.accessories.filter(part=>part.use==='shoe')).toHaveLength(2);
});

it.each([[3,[540,579,618,657]],[4,[540,568,598,628,657]]] as const)
('измеряет %d неподвижные полосы, если последнюю ошибочно включили в соседний проём', (expected, edges) => {
  const {layout,p}=fixture(), [block]=layout.blocks;
  const end=edges.at(-2)!;
  block.faces.splice(2,1,...edges.slice(0,-2).map((top,i)=>({kind:'drawer' as const,
    bbox:box(218,top,360,edges[i+1]),finish:'board-wood-light-preview-16'})));
  block.faces.at(-1)!.bbox=box(218,end,360,750);
  for(let y=540;y<657;y++)p.data.fill(edges.some(mark=>Math.abs(y-mark)<=1)?45:193,(y*width+218)*3,(y*width+360)*3);
  const absentShelf={...p,data:Buffer.from(p.data)};
  for(let y=680;y<730;y++)absentShelf.data.fill(100,(y*width+218)*3,(y*width+360)*3);
  const scopedSource=structuredClone(layout), stationary=structuredClone(layout), signed=structuredClone(layout);
  completePhotographicCasework(layout,p,'Шкаф по фото.',[fillCard]);
  const panels=block.faces.filter(face=>face.kind==='fixed');
  expect(panels).toHaveLength(expected);
  expect(panels.every(face=>face.finish==='board-wood-light-preview-16')).toBe(true);
  for(const [i,y] of edges.slice(1).entries())expect(Math.abs(panels[i].bbox[3]*height/1000-y)).toBeLessThan(4);
  expect(layout.accessories.filter(part=>part.use==='shoe')).toHaveLength(1);

  const legacy=scopedSource.blocks[0];
  const old=legacy.faces.filter(face=>face.kind==='drawer');
  for(const part of old)part.kind='fixed';
  expect(registerRequestedFixedBank(legacy,old,expected,absentShelf)).toBeUndefined();
  expect(registerRequestedFixedBank(legacy,old,expected,p,'Глухие панели высотой 83 мм.')).toBeUndefined();
  const occupied=structuredClone(legacy);
  occupied.faces.push({kind:'door',bbox:box(218,end+4,360,end+20),pull:{kind:'bar',evidence:'brief'}});
  expect(registerRequestedFixedBank(occupied,occupied.faces.filter(face=>face.kind==='fixed'),expected,p)).toBeUndefined();
  const measured=registerRequestedFixedBank(legacy,old,expected,p);
  expect(measured).toMatchObject({before:old,after:expect.arrayContaining([expect.objectContaining({kind:'fixed'})]),
    openings:{below:legacy.faces.at(-1)}});
  expect(measured?.after).toHaveLength(expected);
  expect(legacy.faces.at(-1)?.bbox[1]).toBe(box(0,end,0,0)[1]);

  completePhotographicCasework(stationary,p,'Оставь '+(expected-1)+' неподвижные панели.',[fillCard]);
  expect(stationary.blocks[0].faces.filter(face=>face.kind==='fixed')).toHaveLength(expected-1);
  completePhotographicCasework(signed,p,'Ровно '+(expected-1)+' выдвижных ящика с направляющими.',[fillCard]);
  expect(signed.blocks[0].faces.filter(face=>face.kind==='drawer')).toHaveLength(expected-1);
});

it('дочитывает границы уже неподвижных полос в неполной визуальной разметке',()=>{
  const {layout,p}=fixture(), [body]=layout.blocks;
  const bounds=[540,553,566,580], fixed=bounds.slice(1).map((end,index):typeof body.faces[number]=>
    ({kind:'fixed',bbox:box(218,bounds[index],360,end)}));
  body.faces.splice(2,1,...fixed);
  body.faces.at(-1)!.bbox=box(218,580,360,750);
  const saved=structuredClone(body), incomplete={...p,data:Buffer.alloc(p.data.length,110)};
  expect(fitConnectedFixedBank(body,fixed,p,'Неподвижные панели высотой 30 мм.')).toBe(false);
  expect(fitConnectedFixedBank(body,fixed,incomplete)).toBe(false);
  expect(body).toEqual(saved);
  expect(fitConnectedFixedBank(body,fixed,p)).toBe(true);
  for(const [index,cut] of [579,618,657].entries())
    expect(Math.abs(fixed[index].bbox[3]*height/1000-cut)).toBeLessThan(4);
  expect(body.faces.at(-1)!.bbox[1]).toBe(fixed.at(-1)!.bbox[3]);
});

it('сохраняет геометрию видимых полос при неполном наборе швов и отдельно проверяет торец обувной полки',()=>{
  const {layout,p}=fixture(), [block]=layout.blocks;
  block.faces[1].bbox=box(218,185,360,554);
  const bands=[box(218,540,360,579),box(218,579,360,618),box(218,618,360,657)];
  block.faces.splice(2,1,...bands.map((bbox,index):typeof block.faces[number]=>({kind:index===1?'fixed':'drawer',bbox})));
  block.faces.at(-1)!.bbox=box(218,663,360,790);
  for(let y=525;y<671;y++)p.data.fill(113,(y*width+218)*3,(y*width+360)*3);
  Object.assign(layout.accessories[0],{bbox:box(218,646,360,650),count:2,depthMm:240});
  // The false smooth change is closer to the centre of the oversized lower box than the true shelf lip.
  for(let y=729;y<750;y++)p.data.fill(60,(y*width+218)*3,(y*width+360)*3);
  const unspecified=structuredClone(layout), finiteStock=structuredClone(layout);
  expect(fitFixedBand(structuredClone(block.faces.slice(2,5)),p)).toBe(false);
  completePhotographicCasework(unspecified,p,'Шкаф по фото.',[]);
  expect(unspecified.blocks[0].faces.filter(face=>face.kind==='drawer')).toHaveLength(2);
  completePhotographicCasework(finiteStock,p,'Шкаф по фото.',[{...fillCard,transcribed:undefined}]);
  expect(finiteStock.blocks[0].faces.filter(face=>face.kind==='drawer')).toHaveLength(2);

  completePhotographicCasework(layout,p,'Шкаф по фото.',[fillCard]);
  expect(block.faces.filter(face=>face.kind==='fixed').map(face=>face.bbox)).toEqual(bands);
  expect(block.faces.filter(face=>face.kind==='drawer')).toHaveLength(0);
  expect(layout.confirmedCounts?.drawers).toBe(0);
  const shelf=layout.accessories.filter(part=>part.use==='shoe');
  expect(shelf).toHaveLength(1);
  expect(shelf[0]).toMatchObject({id:'deck',depthMm:240,count:undefined});
  expect(Math.abs((shelf[0].bbox[1]+shelf[0].bbox[3])*height/2000-704)).toBeLessThan(4);
  expect(caseworkObservationNotes(layout).join(' ')).toContain('Если полосы должны открываться, укажите механизм.');
});

it('сохраняет корпус с видимой фурнитурой и локализует предположение о движении только в соседней полосе',()=>{
  const {layout,p}=fixture(), [block]=layout.blocks;
  block.bbox=box(40,40,425,750);
  const real:typeof block.faces[number]={kind:'drawer',bbox:box(373,540,419,600),pull:{kind:'bar',bbox:box(383,554,412,562)}};
  block.faces.push(structuredClone(real));
  const signed=structuredClone(layout);
  signed.blocks[0].faces[2].pull={kind:'recessed',form:'recess',milling:'face-groove',evidence:'visual',bbox:box(230,547,350,560)};
  completePhotographicCasework(signed,p,'Шкаф по фото.',[fillCard]);
  expect(signed.blocks[0].faces.some(face=>face.kind==='drawer'&&face.pull?.milling==='face-groove')).toBe(true);
  completePhotographicCasework(layout,p,'Шкаф по фото.',[fillCard]);
  expect(block.faces.filter(face=>face.kind==='drawer')).toEqual([real]);
  expect(layout.confirmedCounts?.drawers).toBe(1);
});

it('убирает прежнюю метку дна после уточнения контура и сохраняет отдельно заданную полку',()=>{
  const {layout,p}=fixture();
  layout.accessories.push({id:'stale-base',parentId:'shell',kind:'shelf',projection:'flush',bbox:box(219,765,359,770)},
    {id:'independent',parentId:'shell',kind:'shelf',projection:'projecting',depthMm:180,bbox:box(219,770,359,776)});
  completePhotographicCasework(layout,p,'Шкаф по фото.',[fillCard]);
  expect(layout.accessories.filter(part=>part.kind==='shelf').map(part=>part.id).sort()).toEqual(['deck','independent']);
});

it('сохраняет настоящие ящики, когда механизм подписан пользователем',()=>{
  const {layout,p}=fixture();
  completePhotographicCasework(layout,p,'Шкаф с 3 выдвижными ящиками.',[]);
  expect(layout.blocks[0].faces.filter(face=>face.kind==='drawer').reduce((n,face)=>n+(face.count??1),0)).toBe(3);
  expect(layout.blocks[0].faces.some(face=>face.kind==='fixed')).toBe(false);
  expect(layout.confirmedCounts?.drawers).toBeUndefined();
});

it.each(['Справа под нишей указаны направляющие BLUM.', 'В другом секторе слева стоят направляющие BLUM.'])
('не объявляет наблюдаемые ящики глухими при подтверждённой направляющей: %s', instruction=>{
  const {layout,p}=fixture();
  completePhotographicCasework(layout,p,'Шкаф по фото.',[{image:2,role:'specification',transcribed:true,subject:'Карточка',
    requirements:['Внутреннее наполнение: открытая ниша и обувная полка.'],layout:[instruction],measured:[],uncertainty:[]}]);
  expect(layout.blocks[0].faces.filter(face=>face.kind==='drawer').reduce((n,face)=>n+(face.count??1),0)).toBe(3);
  expect(layout.confirmedCounts?.drawers).toBeUndefined();
});

it('считает настоящие ящики соседнего корпуса после переклассификации полос',()=>{
  const {layout,p}=fixture();
  layout.blocks.push({id:'side',kind:'cabinet',bbox:box(365,40,430,750),faces:[{kind:'drawer',count:2,repeat:'y',bbox:box(365,40,430,750),
    pull:{kind:'bar',form:'projecting',bbox:box(385,315,410,327)}}]});
  completePhotographicCasework(layout,p,'Шкаф по исходному виду.',[]);
  expect(layout.blocks[0].faces.filter(face=>face.kind==='fixed')).toHaveLength(3);
  expect(layout.blocks[1].faces[0]).toMatchObject({kind:'drawer',count:2});
  expect(layout.confirmedCounts?.drawers).toBe(2);
});

function paintLightRings(p:TopologyRaster){
  for(let y=230;y<480;y++)for(let x=237;x<346;x++){
    const glowing=[310,383].some(center=>Math.abs(Math.hypot(x-327,y-center)-10)<1.45);
    const decor=x>251&&x<269&&y>305&&y<324;
    if(glowing||decor){const i=(y*width+x)*3;p.data.fill(246,i,i+3);}
  }
}

function openingsOnlyInHints(jitter=0){
  const {layout,p}=fixture(), [block]=layout.blocks;
  const closed=block.faces.filter(face=>face.kind!=='open');
  block.faces=[...closed,{kind:'door',bbox:box(218,40,360,185)}];
  block.pockets=[
    {id:'lit-field',shape:'uncertain',opening:box(218+jitter,185+jitter,362+jitter,540-jitter)},
    {id:'lower-field',shape:'uncertain',opening:box(218-jitter,658+jitter,362+jitter,753-jitter)},
  ];
  Object.assign(layout.accessories[0],{pocketId:'lower-field',bbox:box(218+jitter,700-jitter,362+jitter,709-jitter)});
  layout.accessories.push(...[310,383].map((y,i):FastPerception['accessories'][number]=>({id:'ring-'+i,parentId:block.id,
    kind:'light',fixture:'round-flush',pocketId:'lit-field',bbox:box(315+jitter,y-12+jitter,339+jitter,y+12+jitter)})));
  paintLightRings(p);
  return {layout,block,p};
}

it.each([-3,0,3])('возвращает два пропущенных пролёта между фасадами по отдельным светильникам и полке, разметка %s px',jitter=>{
  const {layout,p,block}=openingsOnlyInHints(jitter), brief='Полные габариты изделия 1120 × 2390 × 520 мм.';
  completePhotographicCasework(layout,p,brief,[fillCard]);
  expect(block.faces.filter(face=>face.kind==='open')).toHaveLength(3);
  expect(block.faces.filter(face=>face.kind==='fixed')).toHaveLength(3);
  const scene=compileScene(compileFastCasework({layout,brief,notes:[fillCard]}).spec);
  const shelf=scene.panels.find(part=>part.name.includes('Обувная полка'))!;
  const right=scene.panels.find(part=>part.role==='side-r')!;
  const left=scene.panels.filter(part=>part.role==='partition'&&part.plane==='yz'&&part.max[0]<right.min[0]).at(-1)!;
  expect(scene.bounds.max[0]-scene.bounds.min[0]).toBeCloseTo(1120,1);
  expect(shelf.min[0]).toBeCloseTo(left.max[0],2);
  expect(shelf.max[0]).toBeCloseTo(right.min[0],2);
  expect(shelf.max[2]-shelf.min[2]).toBeGreaterThan(450);
  expect(scene.panels.some(part=>part.id==='deck/panel')).toBe(false);
  expect(scene.solids?.filter(part=>part.role==='lighting')).toHaveLength(2);
  expect(scene.solids?.filter(part=>part.role==='light-cover')).toHaveLength(2);
});

it.each(['closed','recess','projecting','unlit'] as const)('не выбирает несовместимого владельца отсека (%s)',kind=>{
  const {layout,block,p}=openingsOnlyInHints(), [upper,lower]=block.pockets!;
  const declared={kind:'door' as const,bbox:[...upper.opening] as TopologyBox,pull:{kind:'bar' as const,form:'projecting' as const,evidence:'brief' as const}};
  if(kind==='closed')block.faces.push(declared);
  if(kind==='recess')Object.assign(upper,{shape:'inset',evidence:'brief',wallLayers:2,setbackMm:95});
  if(kind==='projecting')Object.assign(layout.accessories[0],{projection:'projecting',widthMm:550,depthMm:190});
  if(kind==='unlit')for(let y=235;y<480;y++)p.data.fill(113,(y*width+236)*3,(y*width+347)*3);
  completePhotographicCasework(layout,p,'Шкаф по исходному виду.',[fillCard]);
  if(kind==='projecting'){
    expect(layout.accessories[0]).toMatchObject({projection:'projecting',widthMm:550,depthMm:190});
    expect(block.faces.some(face=>face.kind==='open'&&face.bbox[1]>=lower.opening[1]-4)).toBe(false);
  }else{
    expect(block.faces.some(face=>face.kind==='open'&&face.bbox[1]<upper.opening[3])).toBe(false);
    if(kind==='closed')expect(block.faces).toContainEqual(declared);
    if(kind==='recess')expect(upper).toMatchObject({shape:'inset',wallLayers:2,setbackMm:95});
  }
});

it('сохраняет размеры отдельной выступающей полки справа от шкафа',()=>{
  const {layout,block,p}=openingsOnlyInHints();
  const shelf={id:'separate-deck',parentId:block.id,kind:'shelf' as const,projection:'projecting' as const,
    widthMm:191,depthMm:143,thicknessMm:18,bbox:box(365,641,420,650)};
  layout.accessories.push(shelf);
  const brief='Полные габариты шкафа 1120 × 2390 × 520 мм. Справа от корпуса отдельная настенная полка.';
  completePhotographicCasework(layout,p,brief,[fillCard]);
  expect(layout.accessories).toContainEqual(shelf);
  const scene=compileScene(compileFastCasework({layout,brief,notes:[fillCard]}).spec);
  const external=scene.panels.find(part=>part.id==='separate-deck/panel')!;
  expect(external.min[0]).toBeGreaterThan(1120);
  expect(external.max[0]-external.min[0]).toBeCloseTo(191,2);
  expect(external.max[2]-external.min[2]).toBeCloseTo(143,2);
  expect(scene.panels.filter(part=>part.name==='Обувная полка')).toHaveLength(1);
});

it('восстанавливает отдельные световые кольца без меток модели и сохраняет запрет подсветки',()=>{
  const {layout,p}=fixture();
  paintLightRings(p);
  const forbidden=structuredClone(layout);
  completePhotographicCasework(forbidden,p,'Открытая ниша без подсветки.',[]);
  expect(forbidden.accessories.filter(part=>part.kind==='light')).toHaveLength(0);
  completePhotographicCasework(layout,p,'Шкаф по фото.',[]);
  const lenses=layout.accessories.filter(part=>part.fixture==='round-flush');
  expect(lenses).toHaveLength(2);
  lenses.forEach((lens,i)=>expect(Math.abs((lens.bbox[1]+lens.bbox[3])*height/2000-[310,383][i])).toBeLessThan(1.5));
  expect(lenses.every(part=>part.kind==='light'&&part.projection==='flush')).toBe(true);
});

it('убирает агрегированную метку крючков на двух кольцах, сохраняя два крючка в другой части ниши',()=>{
  const {layout,p}=fixture();
  paintLightRings(p);
  layout.inventory={hooks:4};
  layout.accessories.push({id:'same-rings',parentId:'shell',kind:'hooks',count:2,bbox:box(315,298,339,395)},
    {id:'physical-hooks',parentId:'shell',kind:'hooks',count:2,bbox:box(248,270,268,420)});
  const signed=structuredClone(layout);
  completePhotographicCasework(layout,p,'Шкаф по фото.',[]);
  expect(layout.accessories.filter(part=>part.fixture==='round-flush')).toHaveLength(2);
  expect(layout.accessories.filter(part=>part.kind==='hooks').map(part=>part.id)).toEqual(['physical-hooks']);
  expect(layout.confirmedCounts?.hooks).toBe(2);
  completePhotographicCasework(signed,p,'Сохрани 4 крючка в открытой нише.',[]);
  expect(signed.accessories.filter(part=>part.kind==='hooks').map(part=>part.id)).toEqual(['same-rings','physical-hooks']);
  expect(signed.accessories.filter(part=>part.kind==='light')).toHaveLength(0);
  expect(signed.confirmedCounts?.hooks).toBeUndefined();
});

it('сводит метку зеркала и подтверждённый ободок одной детали, сохраняя отдельное зеркало и буквальное задание',()=>{
  const {layout,p}=fixture();
  const alias={id:'alias',parentId:'shell',kind:'mirror' as const,bbox:box(313,296,341,324),count:1};
  const separate={id:'separate',parentId:'shell',kind:'mirror' as const,bbox:box(260,310,293,378)};
  layout.accessories.push(alias,separate);
  const signed=structuredClone(layout), unlit=structuredClone(layout);
  completePhotographicCasework(unlit,p,'Шкаф по фото.',[]);
  expect(unlit.accessories.filter(a=>a.kind==='mirror').map(a=>a.id)).toEqual(['alias','separate']);
  paintLightRings(p);
  completePhotographicCasework(layout,p,'Шкаф по фото.',[]);
  expect(layout.accessories.filter(a=>a.kind==='mirror').map(a=>a.id)).toEqual(['separate']);
  expect(layout.accessories.filter(a=>a.fixture==='round-flush'&&a.lightPattern==='ring')).toHaveLength(2);
  completePhotographicCasework(signed,p,'Шкаф. Круглое зеркало в нише.',[]);
  expect(signed.accessories.filter(a=>a.kind==='mirror').map(a=>a.id)).toEqual(['alias','separate']);
  const lights=signed.accessories.filter(a=>a.fixture==='round-flush');
  expect(lights).toHaveLength(1);
  expect(Math.abs((lights[0].bbox[1]+lights[0].bbox[3])*height/2000-383)).toBeLessThan(1.5);
});

it.each(['step','thin-line','sloped','authored'] as const)('привязывает нижний торец верхней створки только к согласованной кромке отсека (%s)',mode=>{
  const {layout,p}=fixture(), b=layout.blocks[0];
  b.faces=[{kind:'door',bbox:box(240,40,340,211)},{kind:'open',bbox:box(242,213,340,515)}];
  const original=structuredClone(b.faces);
  for(let y=193;y<250;y++)for(let x=240;x<341;x++){
    const edge=mode==='sloped'?214+Math.floor((x-240)/14):216;
    const tone=mode==='thin-line'?(y===edge?35:172):(y<edge?172:80);
    const at=(y*width+x)*3;p.data.fill(tone,at,at+3);
  }
  refineDoorAboveOpening(b,p,mode==='authored'?'Высота верхней створки 405 мм.':'');
  if(mode==='step'){
    expect(b.faces[0].bbox[3]).toBe(box(0,0,1,216)[3]);
    expect(b.faces[1].bbox[1]).toBe(b.faces[0].bbox[3]);
  }else expect(b.faces).toEqual(original);
});

it('предлагает планки только с видимой светлой гранью и тенью, сохраняя точный тип или запрет ручек',()=>{
  const {layout,p}=fixture();
  const block=layout.blocks[0];
  block.faces=[{kind:'door',bbox:box(40,40,199,750)},{kind:'door',bbox:box(201,40,360,750)}];
  const fill=(x0:number,x1:number,y0:number,y1:number,tone:number)=>{
    for(let y=y0;y<y1;y++)p.data.fill(tone,(y*width+x0)*3,(y*width+x1)*3);
  };
  fill(40,360,40,750,171);fill(199,201,40,750,81);
  fill(193,197,412,748,210);fill(197,199,412,748,99);
  fill(201,205,412,748,210);fill(205,208,412,748,99);
  for(const brief of ['Не нужны накладные ручки.','Ручки не устанавливать.', 'У дверей врезные ручки.',
    'Ручки фрезерованные или открывание от нажатия.','Дверцы открываются нажатием.']){
    const denied=structuredClone(block);
    expect(photographDoorProfiles(denied,p,brief),brief).toEqual([]);
    expect(denied.faces.every(face=>!face.pull)).toBe(true);
  }
  const marked=structuredClone(block);
  marked.faces[0].pull={kind:'recessed',milling:'face-groove',bbox:box(178,416,184,672)};
  expect(photographDoorProfiles(marked,p,'')).toEqual([]);
  expect(marked.faces[0].pull?.milling).toBe('face-groove');
  const selected=structuredClone(block), [one,other]=selected.faces;
  expect(photographDoorProfiles(selected,p,'',new Set([one]))).toEqual([one.bbox]);
  expect(one.pull?.kind).toBe('bar');
  expect(other.pull).toBeUndefined();
  const shifted=structuredClone(block);
  shifted.faces[0].bbox=box(40,40,204,750);shifted.faces[1].bbox=box(210,40,360,750);
  expect(photographDoorProfiles(shifted,p,'')).toHaveLength(2);
  expect(photographDoorProfiles(block,p,'У ящиков ручки утопленные.')).toHaveLength(2);
  expect(block.faces.every(face=>face.pull?.kind==='bar'&&face.pull.sameFinish)).toBe(true);

  fill(193,199,412,748,101);fill(201,208,412,748,101);
  const dark=structuredClone(marked);
  dark.faces.forEach(face=>{delete face.pull;});
  expect(photographDoorProfiles(dark,p,'')).toEqual([]);
});

function dividedOpening(axis:'x'|'y', count:number, repeat?:'x'|'y') {
  const {layout,p}=fixture(), [block]=layout.blocks;
  const frame:[number,number,number,number]=[45,300,383,625], cut=axis==='x'?192:489;
  const [left,top,right,bottom]=frame;
  for(let y=top;y<bottom;y++)for(let x=left;x<right;x++){
    const pos=axis==='x'?x:y, value=Math.abs(pos-cut)<=3?210:pos<cut?83:97;
    const i=(y*width+x)*3;p.data.fill(value,i,i+3);
  }
  block.bbox=box(...frame);block.faces=[{kind:'open',bbox:box(...frame),count,repeat}];
  return {layout,block,p,cut,frame};
}

it.each([['x',2,'x'],['y',2,'y'],['y',3,'y'],['y',2,undefined],['x',2,'y']] as const)
('размечает открытые ячейки по своему торцу, в кадре %s, в описании %s/%s',(axis,count,repeat)=>{
  const {block,p,cut}=dividedOpening(axis,count,repeat);
  const outer=[...block.faces[0].bbox], i=axis==='x'?0:1, size=axis==='x'?width:height;
  normalizePhotoOpenings(block,p);
  expect(block.faces).toHaveLength(2);
  expect(block.faces.every(f=>f.openingCell&&f.count===undefined&&f.repeat===undefined)).toBe(true);
  expect(block.faces[0].bbox[i]).toBe(outer[i]);
  expect(block.faces[1].bbox[i+2]).toBe(outer[i+2]);
  const boundary=block.faces[0].bbox[i+2];
  expect(block.faces[1].bbox[i]).toBe(boundary);
  expect(Math.abs(boundary*size/1000-cut)).toBeLessThan(6);
});

it('не дублирует две явные ячейки, если тот же проём описан одной группой',()=>{
  const {block,p,cut,frame:[left,top,right,bottom]}=dividedOpening('y',2,'y');
  block.faces.push({kind:'open',bbox:box(left,top,right,cut-3)},
    {kind:'open',bbox:box(left,cut+3,right,bottom)});
  const detail=block.faces.slice(1).map(f=>f.bbox);
  normalizePhotoOpenings(block,p);
  expect(block.faces.map(f=>f.bbox)).toEqual(detail);
  expect(block.faces.every(f=>f.openingCell)).toBe(true);
});

it('сохраняет геометрию разметки без оптического подтверждения и принимает неуказанную ось на входе',()=>{
  const {block,p}=dividedOpening('y',2);
  const group=structuredClone(block.faces[0]);
  normalizePhotoOpenings(block,{...p,data:Buffer.alloc(p.data.length,110)});
  expect(block.faces[0]).toEqual(group);
  const sizes=[{width,height}], observation=readPhotoDimensions({role:'assistant',content:JSON.stringify({kind:'cabinet',subject:'Корпус',
    sources:[{image:1,role:'appearance'}],overview:{image:1,quad:[[45,300],[383,300],[383,625],[45,625]],framing:'full',pose:'front'},
    cabinet:{faces:[{kind:'open',count:2,bbox:[45,300,383,625]}]}})},sizes,'json');
  const found=asCaseworkPhotoObservation(observation,sizes)!;
  normalizePhotoOpenings(found.blocks[0],p);
  expect(found.blocks[0].faces).toHaveLength(2);
  expect(found.blocks[0].faces.every(f=>f.openingCell)).toBe(true);
});

it('сохраняет групповой фасад без оси и принимает две угловые точки в ответе модели',()=>{
  const {p}=fixture(), sizes=[{width,height}];
  const response={kind:'cabinet',subject:'Шкаф',sources:[{image:1,role:'appearance'}],
    overview:{image:1,quad:[[40,40],[360,40],[360,750],[40,750]],framing:'full',pose:'front'},
    cabinet:{faces:[{kind:'door',count:4,bbox:[[40,40],[218,750]]},
      {count:3,finish:'древесный декор'}, {kind:'drawer',count:0,bbox:[235,546,352,593]}]}};
  const parsed=readPhotoDimensions({role:'assistant',content:JSON.stringify(response)},sizes,'json');
  expect(parsed.kind).toBe('cabinet');
  if(parsed.kind!=='cabinet')throw Error('Expected preserved facade group');
  expect(parsed.cabinet?.faces).toMatchObject([{kind:'door',count:4,bbox:[40,40,218,750]}]);
  expect(parsed.cabinet?.faces[0].repeat).toBeUndefined();
  const found=asCaseworkPhotoObservation(parsed,sizes)!;
  const ambiguous=structuredClone(found.blocks[0]);
  normalizePhotoFacadeLeaves(ambiguous,{...p,data:Buffer.alloc(p.data.length,140)},'');
  expect(ambiguous.faces).toEqual(found.blocks[0].faces);
  normalizePhotoFacadeLeaves(found.blocks[0],p,'');
  expect(found.blocks[0].faces).toHaveLength(4);
});
