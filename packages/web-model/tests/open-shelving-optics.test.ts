import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { compileScene } from '../src/scene.js';
import { modelError, webSpecSchema } from '../src/spec.js';
import { refineOpenShelfPhoto } from '../src/open-shelving-optics.js';
import { designNamedOpenShelf, locateShelfFront, normalizedShelfQuad, readShelfRows, recoverShelfFront } from '../src/open-shelving-vision.js';

const rasterSize = { width: 980, height: 880 };
const corners = [[106, 82], [902, 82], [902, 808], [106, 808]];
const front = normalizedShelfQuad(corners, rasterSize, 'pixels')!;
const observed = [3, 2, 1];
const draft = readShelfRows({content: JSON.stringify({
  back: 'panel', tone: 'light-wood', thickness: { side: .022, top: 26, shelf: 20, divider: 20, plinth: 40 },
  rows: observed.map((cells,i)=>({ cells, lower: [240,560,1000][i] })),
})})!;

function photo(boards: boolean, rightCellEmpty = false, omitLowerUpright = false, variation?:'closed'|'step'|'empty') {
  const stroke = (x:number,y:number,w:number,h:number,c='#ba9774') => '<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" fill="'+c+'"/>';
  const marks:string[] = [stroke(0,0,980,880,'#512e24'),stroke(106,82,796,726,'#474647')];
  if(boards) {
    const cards=['#e6cfe2','#577b84','#424541','#785938'];
    if(variation!=='empty')for (const [a,y] of [133,316].entries()) for (let i=0;i<36;i++) {
      const x=133+i*20;
      if(rightCellEmpty && a===1 && x>644)continue;
      marks.push(stroke(x,y+(i*37)%39,9+i%7,74-(i*37)%39,cards[(i+2*a)%cards.length]));
    }
    marks.push(stroke(106,82,18,726),stroke(884,82,18,726),stroke(124,82,760,19),stroke(124,240,760,12),
      stroke(124,436,760,14),stroke(124,742,760,49));
    for(const [top,bottom] of [[101,240],[252,436]])for(const x of [371,622]){
      if(omitLowerUpright&&top===252&&x===622)continue;
      marks.push(stroke(x,top,13,bottom-top));
    }
  }
  if(variation==='closed')marks.push(stroke(124,101,760,139,'#ba9774'));
  if(variation==='step')marks.push(stroke(106,82,148,153,'#512e24'));
  return sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="980" height="880">'+marks.join('')+'</svg>')).png().toBuffer();
}

function obliquePhoto(uprights: readonly number[][] = [[.22,.41,.60,.79],[.22,.41,.60,.79]], floating: readonly number[][] = [[],[]]) {
  const map=(x:number,y:number):[number,number]=>{
    const divisor=1+x*.39+y*.07;
    return [(155+820*x+30*y)/divisor,(65+150*x+780*y)/divisor];
  };
  const rectangle=(left:number,top:number,right:number,bottom:number,tone:string)=>
    '<polygon points="'+[map(left,top),map(right,top),map(right,bottom),map(left,bottom)].join(' ')+'" fill="'+tone+'"/>';
  const board='#afa189';
  const parts=['<rect width="980" height="880" fill="#c4bfad"/>',
    rectangle(-.12,0,0,1,'#7c7569'),rectangle(0,0,1,1,'#4a4742'),
    rectangle(0,0,1,.058,board),rectangle(0,.466,1,.536,board),rectangle(0,.941,1,1,board),
    rectangle(0,0,.033,1,board),rectangle(.967,0,1,1,board)];
  for(const [row,[top,bottom]] of [[.058,.466],[.536,.941]].entries()){
    for(const x of uprights[row])parts.push(rectangle(x-.006,top,x+.006,bottom,board));
    for(const x of floating[row])parts.push(rectangle(x-.006,top,x+.006,bottom-.098,board));
  }
  for(let index=0;index<9;index++){
    const x=663+index*14;
    parts.push('<path d="M '+x+' 632 l 122 200" stroke="#f0eaea" stroke-width="6"/>');
  }
  const guide=[map(-.04,0),map(1,0),map(1,.995).map((value,axis)=>value+(axis?45:33)),map(-.04,1)];
  return {guide:normalizedShelfQuad(guide,rasterSize,'pixels')!,
    raster:sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="980" height="880">'+parts.join('')+'</svg>')).png().toBuffer()};
}

function bookSpinesNextToUpright() {
  const board='#bba384', voidColor='#474647';
  const rectangle=(x:number,y:number,w:number,h:number,tone:string)=>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${tone}"/>`;
  const parts=[rectangle(0,0,980,880,'#594b42'),rectangle(106,82,796,726,voidColor)];
  for(const [y,shelf] of [[101,246],[263,416]]) {
    // The two coincident pale spines have air above them. The manufactured
    // upright is visible all the way to the board above each row.
    parts.push(rectangle(294,y+28,8,shelf-y-35,'#ad9d87'));
    for(const x of [312,500,686])parts.push(rectangle(x,y,14,shelf-y,board));
  }
  parts.push(rectangle(309,133,17,113,voidColor),rectangle(326,133,6,108,board),
    rectangle(106,82,18,726,board),rectangle(884,82,18,726,board),
    rectangle(124,82,760,19,board),rectangle(124,246,760,17,board),rectangle(124,416,760,17,board),
    rectangle(124,622,760,17,board),rectangle(124,756,760,52,board));
  const svg='<svg xmlns="http://www.w3.org/2000/svg" width="980" height="880">'+parts.join('')+'</svg>';
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function designShelf(raster:Buffer,quad:typeof front,cells:number[],detail:unknown={},requirements='') {
  const calls:string[]=[];
  const result=await designNamedOpenShelf({text:'Собери открытый стеллаж по фотографии. Размеры 1150 × 900 × 330 мм. '+requirements,
    current:null,history:[],images:[{mimeType:'image/png',data:raster.toString('base64')}]},
    {views:[],roles:['appearance'],sizes:[rasterSize],notes:[],hints:[]},
    {session:'offline-shelving',deadline:Infinity,call:async request=>{
      const operation=request.outputValidator!.operation;
      calls.push(operation);
      const body=operation==='furniture_locate_shelving'?
        {kind:'open',quad,coordinateSpace:'normalized',back:'panel',cells,tone:'light-wood'}:detail;
      const answer={role:'assistant',content:JSON.stringify(body)};
      expect(request.outputValidator!.validate(answer)).toBe(true);
      return answer;
    }});
  expect(result?.kind).toBe('propose');
  if(result?.kind!=='propose')throw Error(result?.text??'Shelf proposal expected');
  return {result,calls};
}

async function replayFrames(raster:Buffer,answers:unknown[],requirements='') {
  const attempts:{operation:string;review:boolean;accepted:boolean}[]=[];
  const result=await designNamedOpenShelf({text:'Собери открытый стеллаж. Размеры 1150 × 900 × 330 мм. '+requirements,
    current:null,history:[],images:[{mimeType:'image/png',data:raster.toString('base64')}]},
    {views:[],roles:['appearance'],sizes:[rasterSize],notes:[],hints:[]},
    {session:'offline-partial-frames',deadline:Infinity,call:async request=>{
      const validator=request.outputValidator!;
      const answer={role:'assistant' as const,content:JSON.stringify(answers[attempts.length]??{})};
      const accepted=validator.validate(answer);
      attempts.push({operation:validator.operation,review:request.visualRead==='review',accepted});
      if(!accepted)throw modelError('MODEL_INVALID','Некорректная рамка');
      return answer;
    }});
  return {result,attempts};
}

const shelfAnnotation={kind:'open',coordinateSpace:'pixels',tone:'light-wood',back:'panel',cells:[3,3,1]};

describe('open shelving from photographed structural edges', () => {
  it('uses natural pixel coordinates, normalized coordinates and equivalent named points', () => {
    expect(normalizedShelfQuad(corners.map(([x,y])=>({x,y})),rasterSize,'native')).toEqual(front);
    const [topLeft,topRight,bottomRight,bottomLeft]=corners;
    expect(normalizedShelfQuad({topLeft,topRight,bottomLeft,bottomRight},rasterSize,'pixels')).toEqual(front);
    expect(locateShelfFront({coordinateSpace:'pixels',body:{frontQuad:corners}},rasterSize)).toEqual(front);
    expect(normalizedShelfQuad(front,rasterSize,'normalized')).toEqual(front);
    expect(normalizedShelfQuad([[101,90],[1400,100],[1450,1480],[100,1500]],{width:1800,height:1920})).toBeDefined();
    expect(normalizedShelfQuad([corners[0],corners[2],corners[1],corners[3]],rasterSize,'px')).toBeUndefined();
    expect(normalizedShelfQuad(corners,{width:800,height:800},'px')).toBeUndefined();
  });

  it('admits a unique full frame and preserves conflicting labels, cropped images, and other sources', () => {
    const namedWrong={topLeft:corners[2],topRight:corners[1],bottomRight:corners[0],bottomLeft:corners[3]};
    const wrongOrder=[corners[2],corners[1],corners[3],corners[0]], bbox=[106,82,902,808];
    expect(recoverShelfFront({...shelfAnnotation,front:{bbox}},rasterSize,1)).toEqual(front);
    expect(recoverShelfFront({...shelfAnnotation,quad:wrongOrder},rasterSize,1)).toEqual(front);
    expect(recoverShelfFront({...shelfAnnotation,quad:bbox},rasterSize,1)).toEqual(front);
    for(const partial of [
      {bbox,coordinateSpace:undefined}, {bbox,coordinateSpace:'millimetres'}, {bbox,framing:'partially-obscured'},
      {bbox,framing:'full',status:'unresolved'},{bbox,image:2}, {bbox,kind:'mixed'},
      {bbox,frame:{bbox:[89,130,788,740]}}, {bbox,quad:namedWrong}, {quad:[[490,62],[182,440],[799,440],[490,801]]},
      {quad:wrongOrder.map(([x,y],i)=>({x,y,label:i?'other':'topLeft'}))},
      {bbox:[0,0,rasterSize.width,rasterSize.height]},
    ])expect(recoverShelfFront({...shelfAnnotation,...partial},rasterSize,1),JSON.stringify(partial)).toBeUndefined();
  });

  it('publishes a partial frame only after measuring all physical openings, including differing counts', async () => {
    const raster=await photo(true,true,true,'empty'), partial={...shelfAnnotation,cells:[3,2,1],body:{bbox:[106,82,902,808]}};
    const {attempts,result}=await replayFrames(raster,[partial]);
    expect(attempts).toEqual([{operation:'furniture_locate_shelving',review:false,accepted:true}]);
    expect(result?.kind).toBe('propose');
    if(result?.kind!=='propose')throw Error(result?.text??'No complete optical result');
    const grid=result.spec.modules[0].shelfGrid!;
    expect(grid.rows.map(row=>row.dividers.length+1)).toEqual([3,2,1]);
    const scene=compileScene(result.spec);
    expect(scene.panels.filter(panel=>panel.role==='partition')).toHaveLength(3);
    expect(scene.panels.filter(panel=>panel.role==='shelf')).toHaveLength(2);
    expect(grid.rows[0].bottom).not.toBeCloseTo(1/3,2);
  });

  it('does not count a shorter supported row as complete when the observed cell count still needs an edge', async () => {
    const {attempts,result}=await replayFrames(await photo(true,true,true),[
      {...shelfAnnotation,cells:[3,2,1],bbox:[106,82,902,808]},{kind:'other'},
    ]);
    expect(result).toBeUndefined();
    expect(attempts.map(a=>a.review)).toEqual([false,true]);
  });

  it('restores the perspective from uniquely unordered points and checks the entire structure before review', async () => {
    const {raster,guide}=obliquePhoto(), image=await raster;
    const full={...shelfAnnotation,coordinateSpace:'normalized',quad:guide,cells:[5,5]};
    const partial={...full,quad:[guide[2],guide[0],guide[3],guide[1]]};
    const compared=await replayFrames(image,[full]);
    const repaired=await replayFrames(image,[partial]);
    expect(repaired.attempts).toEqual([{operation:'furniture_locate_shelving',review:false,accepted:true}]);
    expect(repaired.result?.kind).toBe('propose');
    expect(repaired.result).toEqual(compared.result);
  });

  it('reserves a single reviewed frame for complete canvas, wrong region, irregular frame and physically closed bays', async () => {
    const working=await photo(true,true);
    const cases=[{picture:working,frame:[12,12,968,868]}, {picture:working,frame:[60,301,426,756]},
      {picture:await photo(true,true,false,'step'),frame:[106,82,902,808]},
      {picture:await photo(true,true,false,'closed'),frame:[106,82,902,808]}];
    for(const {picture,frame} of cases){
      const result=await replayFrames(picture,[{...shelfAnnotation,bbox:frame},{kind:'other'}]);
      expect(result.result,frame.join(',')).toBeUndefined();
      expect(result.attempts.map(a=>[a.operation,a.review])).toEqual([['furniture_locate_shelving',false],['furniture_locate_shelving',true]]);
    }
    const labelled=await replayFrames(working,[{...shelfAnnotation,kind:'mixed',bbox:[106,82,902,808]}]);
    expect(labelled.result).toBeUndefined();
    expect(labelled.attempts).toHaveLength(1);
    const authored=await replayFrames(working,[{...shelfAnnotation,bbox:[106,82,902,808]},{kind:'other'}], 'Два ряда по четыре ячейки.');
    expect(authored.result).toBeUndefined();
    expect(authored.attempts.map(a=>a.accepted)).toEqual([false,true]);
  });

  it('keeps fractional thicknesses when the interpreted row positions use thousandths', () => {
    expect(draft.sideFraction).toBe(.022);
    expect(draft.endFraction).toBe(.026);
    expect(draft.baseFraction).toBe(.04);
  });

  it('finds a narrow separating board beside an empty opening, while the shelf continues underneath it', async () => {
    const extracted=await refineOpenShelfPhoto(await photo(true,true),front,draft);
    expect(extracted?.grid.rows.map(row=>row.dividers.length+1)).toEqual([3,3,1]);
    const grid=extracted!.grid;
    const spec=webSpecSchema.parse({version:1,name:'Test shelving',modules:[{
      id:'case',name:'Case',width:1100,height:900,depth:320,doors:0,shelves:0,plinth:Math.round(grid.baseFraction*900),shelfGrid:grid,
    }]});
    const scene=compileScene(spec), shelves=scene.panels.filter(p=>p.role==='shelf');
    expect(shelves).toHaveLength(2);
    expect(scene.panels.filter(p=>p.role==='partition')).toHaveLength(4);
    const l=scene.panels.find(p=>p.role==='side-l')!,r=scene.panels.find(p=>p.role==='side-r')!;
    expect(shelves.every(p=>p.min[0]===l.max[0]&&p.max[0]===r.min[0])).toBe(true);
    expect(1-(shelves[0].min[1]+shelves[0].max[1])/1800).toBeCloseTo((246-82)/726,2);
    expect(1-(shelves[1].min[1]+shelves[1].max[1])/1800).toBeCloseTo((443-82)/726,2);
  });

  it('leaves reported estimates alone when no independent board edges are photographed', async () => {
    expect(await refineOpenShelfPhoto(await photo(false),front,draft)).toBeUndefined();
  });

  it('preserves unequal row counts when the neighbouring slot has no divider', async () => {
    const extracted=await refineOpenShelfPhoto(await photo(true,true,true),front,draft);
    expect(extracted?.grid.rows.map(row=>row.dividers.length+1)).toEqual([3,2,1]);
  });

  it('drops an overcounted book spine when both rows support the smaller grid', async () => {
    const estimate={...draft,rows:[
      {...draft.rows[0],dividers:[.25,.5,.75]},{...draft.rows[1],dividers:[.33,.66]},draft.rows[2],
    ]};
    const extracted=await refineOpenShelfPhoto(await photo(true,true),front,estimate);
    expect(extracted?.grid.rows.map(row=>row.dividers.length+1)).toEqual([3,3,1]);
  });

  it('registers the same upright edges across adjacent rows when the guide includes a rear wall',async()=>{
    const {raster,guide}=obliquePhoto();
    const estimate={...draft,sideFraction:.066,verticalFraction:.027,endFraction:.031,shelfFraction:.030,baseFraction:0,
      rows:[{bottom:.6,dividers:[.2,.4,.6,.8]},{bottom:1,dividers:[.2,.4,.6,.8]}]};
    const observed=await refineOpenShelfPhoto(await raster,guide,estimate);
    expect(observed?.evidence).toMatchObject({measuredSides:true,dividerRows:2,dividers:8});
    expect(observed?.grid.rows.map(row=>row.dividers.length+1)).toEqual([5,5]);
    expect(observed?.grid.sideFraction).toBeCloseTo(.033,2);
    expect(Math.abs(observed!.grid.shelfFraction-.070)).toBeLessThan(.01);
    expect(observed?.grid.verticalFraction).toBeCloseTo(.012,2);
    expect(observed?.grid.rows[0].bottom).toBeCloseTo(.500,2);
  });

  it.each([false,true])('registers independently unequal bays without imposing a uniform spacing (%s)',async(staggered)=>{
    const actual=[[.154,.389,.573,.838],staggered?[.201,.414,.659,.83]:[.154,.389,.573,.838]];
    const {raster,guide}=obliquePhoto(actual);
    const estimate={...draft,sideFraction:.03,verticalFraction:.012,endFraction:.058,shelfFraction:.07,baseFraction:0,
      rows:[{bottom:.51,dividers:[.2,.4,.6,.8]},{bottom:1,dividers:[.2,.4,.6,.8]}]};
    const found=await refineOpenShelfPhoto(await raster,guide,estimate);
    expect(found?.evidence).toMatchObject({measuredSides:true,dividerRows:2,dividers:8});
    const grid=found!.grid;
    for(const [r,row] of grid.rows.entries())for(const [i,divider] of row.dividers.entries()){
      const center=grid.sideFraction+divider*(1-2*grid.sideFraction);
      expect(Math.abs(center-actual[r][i])).toBeLessThan(.009);
    }
  });

  it('uses the joins at the leading shelves to recover an upright partly hidden by aligned book spines',async()=>{
    const expected=readShelfRows({content:JSON.stringify({back:'panel',rows:
      [{cells:4,lower:210},{cells:4,lower:430},{cells:1,lower:710},{cells:1,lower:1000}]})})!;
    const found=await refineOpenShelfPhoto(await bookSpinesNextToUpright(),front,expected);
    expect(found?.evidence).toMatchObject({measuredSides:true,dividerRows:2,dividers:6});
    expect(found?.grid.rows.map(row=>row.dividers.length+1)).toEqual([4,4,1,1]);
    const grid=found!.grid;
    for(const row of grid.rows.slice(0,2)){
      const center=grid.sideFraction+row.dividers[0]*(1-2*grid.sideFraction);
      expect(Math.abs(center-(319-106)/796)).toBeLessThan(.008);
    }
  });

  it('measures the same uprights when the initial guide is shorter and skewed',async()=>{
    const source=await bookSpinesNextToUpright();
    const approximate=readShelfRows({content:JSON.stringify({rows:
      [{cells:4,lower:240},{cells:4,lower:470},{cells:1,lower:740},{cells:1,lower:1000}]})})!;
    const shifted=normalizedShelfQuad([[118,91],[887,99],[887,748],[120,746]],rasterSize,'pixels')!;
    const results=await Promise.all([front,shifted].map(guide=>refineOpenShelfPhoto(source,guide,approximate)));
    for(const result of results){
      expect(result?.evidence).toMatchObject({measuredSides:true,dividerRows:2,dividers:6});
      const {grid}=result!;
      const centers=grid.rows[0].dividers.map(center=>grid.sideFraction+center*(1-2*grid.sideFraction));
      for(const [index,x] of [319,507,693].entries())expect(Math.abs(centers[index]-(x-106)/796)).toBeLessThan(.008);
    }
  });

  it('uses one visual read for unequal, staggered physical openings in perspective',async()=>{
    const observed=[[.154,.389,.573,.838],[.201,.414,.659,.83]];
    const {guide,raster}=obliquePhoto(observed);
    const {result,calls}=await designShelf(await raster,guide,[5,5]);
    expect(calls).toEqual(['furniture_locate_shelving']);
    const [module]=result.spec.modules;
    expect([module.width,module.height,module.depth]).toEqual([1150,900,330]);
    const grid=module.shelfGrid!;
    for(const [i,row] of grid.rows.entries())for(const [j,divider] of row.dividers.entries()){
      const center=grid.sideFraction+divider*(1-2*grid.sideFraction);
      expect(Math.abs(center-observed[i][j])).toBeLessThan(.009);
    }
    const scene=compileScene(result.spec);
    expect(scene.panels.filter(panel=>panel.role==='partition')).toHaveLength(8);
    const shelf=scene.panels.find(panel=>panel.role==='shelf')!;
    expect(shelf.min[0]).toBe(scene.panels.find(panel=>panel.role==='side-l')!.max[0]);
    expect(shelf.max[0]).toBe(scene.panels.find(panel=>panel.role==='side-r')!.min[0]);
  });

  it('uses one visual read for wide shelves with no internal uprights',async()=>{
    const {guide,raster}=obliquePhoto([[],[]]);
    const {result,calls}=await designShelf(await raster,guide,[1,1]);
    expect(calls).toEqual(['furniture_locate_shelving']);
    const parts=compileScene(result.spec).panels;
    expect(parts.filter(panel=>panel.role==='partition')).toHaveLength(0);
    expect(parts.filter(panel=>panel.role==='shelf')).toHaveLength(1);
  });

  it('recovers an undercount from fully joined strips without moving staggered uprights',async()=>{
    const actual=[[.154,.389,.573,.838],[.201,.414,.659,.83]];
    const {guide,raster}=obliquePhoto(actual);
    const {result,calls}=await designShelf(await raster,guide,[4,4]);
    expect(calls).toEqual(['furniture_locate_shelving']);
    const grid=result.spec.modules[0].shelfGrid!;
    expect(grid.rows.map(row=>row.dividers.length+1)).toEqual([5,5]);
    for(const [i,row] of grid.rows.entries())for(const [j,divider] of row.dividers.entries()){
      const centre=grid.sideFraction+divider*(1-2*grid.sideFraction);
      expect(Math.abs(centre-actual[i][j])).toBeLessThan(.009);
    }
  });

  it('uses the detailed route when a partial strip cannot be confirmed in the adjacent row',async()=>{
    const {guide,raster}=obliquePhoto([[.154,.389,.573,.838],[.201,.414,.659]], [[],[.838]]);
    const detail={tone:'light-wood',back:'panel',rows:[{cells:5,lower:500,widths:[.154,.235,.184,.265,.162]},
      {cells:4,lower:1000,widths:[.201,.213,.245,.341]}]};
    const {result,calls}=await designShelf(await raster,guide,[4,4],detail);
    expect(calls).toEqual(['furniture_locate_shelving','furniture_read_open_shelves']);
    expect(result.spec.modules[0].shelfGrid!.rows.map(row=>row.dividers.length+1)).toEqual([5,4]);
  });

  it.each(['Два ряда по четыре открытые ячейки.', 'Крайнюю правую стойку не устанавливай.'])(
    'preserves an explicitly requested topology in the detailed route (%s)',async requirements=>{
    const {guide,raster}=obliquePhoto();
    const detail={tone:'light-wood',back:'panel',rows:[{cells:4,lower:500,widths:[1,1,1,2]},{cells:4,lower:1000,widths:[1,1,1,2]}]};
    const {result,calls}=await designShelf(await raster,guide,[4,4],detail,requirements);
    expect(calls).toEqual(['furniture_locate_shelving','furniture_read_open_shelves']);
    expect(result.spec.modules[0].shelfGrid!.rows.map(row=>row.dividers)).toEqual([[.2,.4,.6],[.2,.4,.6]]);
    });

  it('retains the detail read when a row, an upright or the front frame has no optical proof',async()=>{
    const detail={tone:'light-wood',back:'panel',rows:[{cells:3,lower:260},{cells:3,lower:565},{cells:1,lower:1000}]};
    const clear=await photo(true,true), cropped=await sharp(clear).extract({left:116,top:0,width:864,height:880})
      .resize(rasterSize.width,rasterSize.height,{fit:'fill'}).toBuffer();
    const clipped=normalizedShelfQuad([[0,82],[892,82],[892,808],[0,808]],rasterSize,'pixels')!;
    const variants=[{image:clear,quad:front,cells:[3,1]}, {image:clear,quad:front,cells:[3,3,2]},
      {image:await photo(false),quad:front,cells:[3,3,1]},{image:cropped,quad:clipped,cells:[3,3,1]}];
    for(const [index,{image,quad,cells}] of variants.entries()){
      const {calls,result}=await designShelf(image,quad,cells,detail);
      expect(calls,'Unproven shelving candidate '+index).toEqual(['furniture_locate_shelving','furniture_read_open_shelves']);
      expect(result.spec.modules[0].shelfGrid!.rows.map(row=>row.dividers.length+1)).toEqual([3,3,1]);
    }
  });
});
