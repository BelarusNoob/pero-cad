import {expect,it} from 'vitest';
import {encodeTree,type Tags} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import type {NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {panelSheet} from '../../studio/kernel/panel-sheet.js';

type Band={segment:number;thickness:number;allowance?:number;clip?:boolean;overhung?:number};
type Shape='rectangle'|'curve'|'slanted'|'repeated'|'circle'|'bent';
function sample(bands:Band[],shape:Shape='rectangle',profile:10|23|25=10){
  const tags:Tags=new WeakMap();
  function node(name:string,tag:number,value?:NativeNode['value'],children:NativeNode[]=[]){
    const n={name,value,children};
    tags.set(n,tag);
    return n;
  }
  const group=(name:string,...children:NativeNode[])=>node(name,0,undefined,children);
  const real=(name:string,v:number)=>node(name,5,v);
  const flag=(name:string,v:boolean)=>node(name,v?1:2,v);
  const text=(name:string,s:string)=>node(name,6,s);
  const span=(tag:number,values:number[])=>{
    const bytes=Buffer.alloc(1+8*values.length+Number(tag===0x12));
    bytes[0]=tag;
    values.forEach((v,j)=>bytes.writeDoubleLE(v,1+8*j));
    if(tag===0x12)bytes[bytes.length-1]=1;
    return bytes;
  };
  // Первая запись — вертикальный торец на U+, заданный в обратную сторону.
  const right=shape==='slanted'?780:784;
  const first=span(16,[right,170,784,-30]);
  const segments=shape==='circle'?[span(17,[12,-35,80])]:[
    first,shape==='curve'?span(18,[397,170,784,170,10,170]):span(16,[right,170,10,170]),
    shape==='repeated'?first:span(16,[10,170,10,-30]),span(16,[10,-30,784,-30]),
  ];
  const count=Buffer.alloc(4);
  count.writeUInt32LE(segments.length);
  const frame=group('Trans',real('X',96),real('Y',17),real('Z',52),real('Rx',0),real('Ry',0),
    real('Rz',Math.SQRT1_2),real('Rw',Math.SQRT1_2));
  const rows=bands.map(b=>group('Butt',node('Elem',4,b.segment),text('Mat','Лента'),real('Thick',b.thickness),
    ...b.allowance===undefined?[]:[real('Allowance',b.allowance)],
    ...b.clip===undefined?[]:[flag('Clip',b.clip)],
    ...b.overhung===undefined?[]:[real('Overhung',b.overhung)]));
  const panel=group('Obj',node('Type',4,4002),node('ID',4,19),text('Name','Деталь'),frame,
    text('Mat','Плита'),real('Thick',20),node('TexDir',3,1),real('TexAngle',Math.PI/2),
    node('Contour',7,Buffer.concat([count,...segments])),...rows.length?[group('Butts',...rows)]:[],
    ...shape==='bent'?[flag('Bent',false)]:[]);
  const minor=profile===10?13:profile===23?15:17;
  return encodeTree({tags,header:group('Header',node('Version',3,minor)),document:group('Document',
    node('VersionMajor',3,profile),node('VersionMinor',3,minor),group('Model',panel),group('FurnList'))});
}

const band={segment:0,thickness:.5,clip:false,allowance:.3};
const unresolved={basis:'unresolved',finishedMm:null,coreMm:null,blankMm:null};

it('показывает локальный размер чистой плиты независимо от ориентации детали и текстуры',()=>{
  const result=panelSheet(sample([]));
  expect(result.coverage).toBe('checked');
  expect(result.panels[0].sizes).toMatchObject({
    contourMm:[774,200],finishedMm:[774,200],coreMm:[774,200],blankMm:[774,200],basis:'plain',
  });
});

it.each([10,23] as const)('отделяет подрезку от припуска для четырёх лент в B3D %i',profile=>{
  const bytes=sample([2,0,3,1].map(segment=>({...band,segment})),'rectangle',profile);
  const original=Buffer.from(bytes);
  const sheet=panelSheet(bytes);
  expect(sheet.panels[0].sizes).toMatchObject({basis:'trim-assumed',note:expect.stringMatching(/услов|предпол/iu),
    contourMm:[774,200],finishedMm:[774,200],coreMm:[773,199],blankMm:[773.6,199.6]});
  expect(sheet.panels[0].bands.map(b=>b.segment)).toEqual([2,0,3,1]);
  expect(bytes.equals(original)).toBe(true);
});

it('относит ленту к поперечному размеру и не прибавляет свес к заготовке',()=>{
  const sheet=panelSheet(sample([{...band,thickness:2,allowance:0,overhung:7},
    {...band,segment:1,thickness:1,allowance:1.5,overhung:10}]));
  expect(sheet.panels[0].sizes).toMatchObject({basis:'trim-assumed',coreMm:[772,199],blankMm:[772,200.5]});
});

it('ограничивается габаритом при неясной подрезке, противоречии или непроверенной толщине',()=>{
  for(const rows of [[{...band,clip:true}],[{...band,clip:undefined}],[{...band,allowance:undefined}],
    [{...band,allowance:-1}],[{...band,thickness:0}],[{...band,thickness:774}],[band,band]]){
    expect(panelSheet(sample(rows)).panels[0].sizes).toMatchObject({...unresolved,contourMm:[774,200]});
  }
  expect(panelSheet(sample([band],'rectangle',25)).panels[0].sizes).toMatchObject(unresolved);
});

it('считает габарит самой кривой, не подменяет фигурный контур прямоугольником',()=>{
  for(const kind of ['slanted','repeated','bent'] as const){
    expect(panelSheet(sample([],kind)).panels[0].sizes).toMatchObject({...unresolved,contourMm:[774,200]});
  }
  expect(panelSheet(sample([band],'curve')).panels[0].sizes).toMatchObject({...unresolved,contourMm:[774,587]});
  expect(panelSheet(sample([],'circle')).panels[0].sizes).toMatchObject({...unresolved,contourMm:[160,160]});
});

it('не смешивает полноту чтения размеров и достоверность сверки присадки',()=>{
  const uncertain=panelSheet(sample([{...band,clip:true}]));
  expect(uncertain).toMatchObject({coverage:'checked',panels:[{catalogHoles:0,sizes:unresolved}]});
  const incomplete=panelSheet(sample([band]),{coverage:'unavailable',panels:0,owners:0,matched:0,
    through:0,banded:0,holes:[],notes:[]});
  expect(incomplete).toMatchObject({coverage:'partial',panels:[{catalogHoles:null,
    sizes:{basis:'trim-assumed',coreMm:[773.5,200],blankMm:[773.8,200]}}]});
});
