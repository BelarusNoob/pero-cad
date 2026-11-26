import type { DimensionedView } from './fast-drawing.js';

type Box = readonly [number,number,number,number];
type Pixels = { data:Buffer; width:number; height:number };
type Band = { left:number; right:number; expected:number; top:number; bottom:number };
type FindLine = (axis:0|1,lo:number,hi:number,from:number,to:number,minStrength:number)=>number|undefined;

const median=(values:number[])=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];

function lineCoordinate(p:Pixels,axis:0|1,coarse:number,from:number,to:number) {
  const limit=axis===0?p.width:p.height, cross=axis===0?p.height:p.width;
  const start=Math.max(0,Math.floor(coarse)-5),end=Math.min(limit-1,Math.ceil(coarse)+5);
  const lo=Math.max(0,Math.ceil(from)),hi=Math.min(cross-1,Math.floor(to));
  if(end<=start||hi-lo<10)return;
  const profiles=Array.from({length:end-start+1},(_,row)=>{
    const values:number[]=[];
    for(let along=lo;along<=hi;along+=Math.max(1,Math.floor((hi-lo)/48))){
      const at=(axis===0?along*p.width+start+row:(start+row)*p.width+along)*3;
      values.push(p.data[at]*.2126+p.data[at+1]*.7152+p.data[at+2]*.0722);
    }
    return median(values);
  });
  const gradients=profiles.slice(1).map((value,i)=>({at:start+i+.5,change:value-profiles[i]}));
  const peak=gradients.reduce((best,edge)=>Math.abs(edge.change)>Math.abs(best.change)?edge:best);
  if(Math.abs(peak.change)<4)return;
  // A recessed joint has two opposite edges. A silhouette or a single change of stock has one.
  const reverse=gradients.filter(edge=>edge.change*peak.change<0&&Math.abs(edge.change)>=Math.abs(peak.change)*.31&&
    Math.abs(edge.at-peak.at)<=3).sort((a,b)=>Math.abs(b.change)-Math.abs(a.change))[0];
  if(reverse)return (peak.at+reverse.at)/2;
  const adjacent=gradients.filter(edge=>Math.abs(edge.at-peak.at)<=1&&edge.change*peak.change>0);
  const weight=adjacent.reduce((sum,edge)=>sum+Math.abs(edge.change),0);
  return adjacent.reduce((sum,edge)=>sum+edge.at*Math.abs(edge.change),0)/weight;
}

/** Read a narrow dark joint across two faces, between independently located stiles. */
export function readPhotoClosureSeam(pixels:Pixels,band:Band):number|undefined {
  const {width,height,data}=pixels,{left,right,expected,top,bottom}=band;
  const span=right-left, faceHeight=Math.min(expected-top,bottom-expected);
  if(span<28||faceHeight<18)return;
  const search=Math.min(height*.045,Math.max(6,faceHeight*.22));
  const lo=Math.ceil(Math.max(top+6,expected-search,6)),hi=Math.floor(Math.min(bottom-6,expected+search,height-7));
  if(hi<lo)return;
  const outside=Math.max(2.5,Math.min(4.5,span*.023));
  const inset=Math.max(2,span*.046);
  const count=42, axis=Array.from({length:count},(_,i)=>Math.round(left+inset+(span-2*inset)*i/(count-1)));
  if(axis[0]<0||axis.at(-1)!>=width)return;
  const at=(x:number,y:number)=>{
    const row=Math.floor(y),sub=y-row;
    const value=(offset:number)=>data[offset]*.2126+data[offset+1]*.7152+data[offset+2]*.0722;
    const i=(row*width+x)*3;
    return value(i)*(1-sub)+value(i+3*width)*sub;
  };
  const recess=(x:number,y:number)=>{
    if(y<outside+1||y+outside+2>=height)return 0;
    const a=(at(x,y-outside)+at(x,y-outside-1))/2,b=(at(x,y+outside)+at(x,y+outside+1))/2;
    return Math.min(a,b)-at(x,y);
  };
  const center=(left+right)/2, ramp=Math.min(6,span*.021);
  const candidates:{y:number;tilt:number;score:number}[]=[];
  for(const tilt of [0,-ramp/2,ramp/2,-ramp,ramp])for(let y=lo;y<=hi;y++){
    const values=axis.map(x=>recess(x,y+tilt*(x-center)/span));
    const visible=values.filter(depth=>depth>=9).length;
    if(visible<count*.9||[0,14,28].some(start=>values.slice(start,start+14).filter(value=>value>=9).length<12))continue;
    const narrow=axis.filter((x,i)=>{
      const at=y+tilt*(x-center)/span, threshold=values[i]*.5;
      return values[i]>=9&&(recess(x,at-2)<threshold||recess(x,at+2)<threshold);
    }).length;
    if(narrow<count*.83)continue;
    candidates.push({y,tilt,score:median(values)*Math.sqrt(visible/count)});
  }
  candidates.sort((a,b)=>b.score-a.score);
  const best=candidates[0];
  if(!best||best.score<12||candidates.some(other=>Math.abs(other.y-best.y)>2.4&&other.score>best.score*.73))return;
  // Resolve the valley centre, rather than choosing either retained bright edge.
  const centres=axis.flatMap(x=>{
    const slope=best.tilt*(x-center)/span, mid=best.y+slope, peak=recess(x,mid);
    if(peak<9)return [];
    const samples=[-1,0,1].map(offset=>[mid+offset,Math.max(0,recess(x,mid+offset))] as const)
      .filter(([,depth])=>depth>=Math.max(7,peak*.20));
    const weight=samples.reduce((total,[,depth])=>total+depth,0);
    return [samples.reduce((total,[y,depth])=>total+(y-slope)*depth,0)/weight];
  });
  return centres.length?median(centres):undefined;
}

/** The drawing supplies the search bands. Pixel-confirmed stiles and distant case datums supply the measurement. */
export function dimensionedPhotoClosureSeams(p:Pixels,view:DimensionedView,frame:Box,line:FindLine) {
  const columns=view.columns.filter(column=>column.topMm<=view.heightMm*.8&&column.shelves.some(shelf=>
    shelf.confirmed&&shelf.levelMm>(view.plinthMm??0)&&shelf.toMm<column.topMm-10));
  if(!columns.length)return [];
  const [left,top,right,bottom]=frame, height=bottom-top, nominalY=height/view.heightMm, plinth=view.plinthMm??0;
  const x=(mm:number)=>left+(right-left)*mm/view.widthMm;
  const near=(axis:0|1,expected:number,radius:number,from:number,to:number,strength:number)=>{
    const coarse=line(axis,expected-radius,expected+radius,from,to,strength);
    return coarse===undefined?undefined:lineCoordinate(p,axis,coarse,from,to);
  };
  const lowerExpected=bottom-plinth*nominalY;
  const references=view.shells.filter(shell=>Math.abs(shell.topMm-view.heightMm)<.5).flatMap(shell=>{
    const from=x(shell.leftMm),to=x(shell.rightMm),width=to-from;
    if(width<42)return [];
    const inset=Math.max(4,width*.12);
    const upper=near(1,top,Math.max(5,Math.min(19,height*.032)),from+inset,to-inset,8);
    // The layout box can include a piece of floor beyond the plinth.
    const lower=near(1,lowerExpected,Math.max(6,Math.min(30,height*.05)),from+inset,to-inset,12);
    if(upper===undefined||lower===undefined)return [];
    const scale=(lower-upper)/(view.heightMm-plinth);
    return scale>=nominalY*.94&&scale<=nominalY*1.06?[{upper,lower}]:[];
  });
  if(!references.length||references.some(ref=>Math.abs(ref.upper-references[0].upper)>3||Math.abs(ref.lower-references[0].lower)>3))return [];
  const lower=median(references.map(ref=>ref.lower)), upper=median(references.map(ref=>ref.upper));
  const scale=(lower-upper)/(view.heightMm-plinth), y=(mm:number)=>lower-(mm-plinth)*scale;
  return columns.flatMap(column=>{
    const levels=column.shelves.filter(s=>s.confirmed&&s.levelMm>plinth&&s.toMm<column.topMm-10)
      .sort((a,b)=>b.levelMm-a.levelMm);
    const projectedLeft=x(column.leftMm), projectedRight=x(column.rightMm), width=projectedRight-projectedLeft;
    if(width<30)return [];
    const cabinetTop=y(column.topMm), cabinetBottom=y(plinth), full=cabinetBottom-cabinetTop;
    const radius=Math.max(5,Math.min(19,width*.088)), from=cabinetTop+full*.12,to=cabinetBottom-full*.10;
    const actualLeft=near(0,projectedLeft,radius,from,to,7),actualRight=near(0,projectedRight,radius,from,to,7);
    if(actualLeft===undefined||actualRight===undefined||
      actualRight-actualLeft<width*.81||actualRight-actualLeft>width*1.20)return [];
    return levels.flatMap((s,i)=>{
      const ceiling=i?levels[i-1].levelMm:column.topMm, floor=levels[i+1]?.toMm??plinth;
      const seam=readPhotoClosureSeam(p,{left:actualLeft,right:actualRight,expected:y(s.toMm),top:y(ceiling),bottom:y(floor)});
      if(seam===undefined)return [];
      const frontYmm=Math.round((plinth+(lower-seam)/scale)*10)/10;
      return frontYmm>floor+10&&frontYmm<ceiling-10&&Math.abs(frontYmm-s.levelMm)>1?
        [{leftMm:column.leftMm,rightMm:column.rightMm,dividerBottomMm:s.levelMm,frontYmm}]:[];
    });
  });
}
