import { expect, it } from 'vitest';
import { completePhotographicCasework, photographDoorProfiles, type TopologyBox, type TopologyRaster } from '../src/fast-appearance-topology.js';
import { drawerTopSketchNote } from '../src/construction-evidence.js';
import { caseworkObservationNotes } from '../src/dimension-casework.js';
import type { FastPerception } from '../src/fast-perception.js';

const width=440,height=800;
const box = (left:number,top:number,right:number,bottom:number):TopologyBox => [left,top,right,bottom].map((v,i)=>
  Math.round(v*1000/(i%2?height:width))) as TopologyBox;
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

it('сохраняет настоящие ящики, когда механизм подписан пользователем',()=>{
  const {layout,p}=fixture();
  completePhotographicCasework(layout,p,'Шкаф с 3 выдвижными ящиками.',[]);
  expect(layout.blocks[0].faces.find(face=>face.kind==='drawer')?.count).toBe(3);
  expect(layout.blocks[0].faces.some(face=>face.kind==='fixed')).toBe(false);
  expect(layout.confirmedCounts?.drawers).toBeUndefined();
});

it.each(['Справа под нишей указаны направляющие BLUM.', 'В другом секторе слева стоят направляющие BLUM.'])
('не объявляет наблюдаемые ящики глухими при подтверждённой направляющей: %s', instruction=>{
  const {layout,p}=fixture();
  completePhotographicCasework(layout,p,'Шкаф по фото.',[{image:2,role:'specification',transcribed:true,subject:'Карточка',
    requirements:['Внутреннее наполнение: открытая ниша и обувная полка.'],layout:[instruction],measured:[],uncertainty:[]}]);
  expect(layout.blocks[0].faces.find(face=>face.kind==='drawer')?.count).toBe(3);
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
  expect(photographDoorProfiles(block,p,'У ящиков ручки утопленные.')).toHaveLength(2);
  expect(block.faces.every(face=>face.pull?.kind==='bar'&&face.pull.sameFinish)).toBe(true);

  fill(193,199,412,748,101);fill(201,208,412,748,101);
  const dark=structuredClone(marked);
  dark.faces.forEach(face=>{delete face.pull;});
  expect(photographDoorProfiles(dark,p,'')).toEqual([]);
});
