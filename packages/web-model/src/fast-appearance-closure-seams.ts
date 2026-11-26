type Box = [number,number,number,number];
type Pixels = { data:Buffer; width:number; height:number };
type Band = { left:number; right:number; expected:number; upper:Box; lower:Box };

const median=(values:number[])=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];

/** Read a narrow dark joint across two faces, between independently located stiles. */
export function readPhotoClosureSeam(pixels:Pixels,band:Band):number|undefined {
  const {width,height,data}=pixels,{left,right,expected,upper,lower}=band;
  const span=right-left, leftShared=Math.max(left,upper[0],lower[0]),rightShared=Math.min(right,upper[2],lower[2]);
  const faceHeight=Math.min(upper[3]-upper[1],lower[3]-lower[1]);
  if(span<28||rightShared-leftShared<span*.82||faceHeight<18||
    Math.abs(upper[3]-lower[1])>Math.max(5,faceHeight*.17))return;
  const hint=(upper[3]+lower[1])/2, search=Math.min(height*.045,Math.max(6,faceHeight*.20));
  const aroundHint=Math.max(3,faceHeight*.115);
  const lo=Math.ceil(Math.max(upper[1]+6,expected-search,hint-aroundHint,6)),
    hi=Math.floor(Math.min(lower[3]-6,expected+search,hint+aroundHint,height-7));
  if(hi<lo)return;
  const outside=Math.max(2.5,Math.min(4.5,span*.023));
  const inset=Math.max(2,span*.046);
  const count=42, axis=Array.from({length:count},(_,i)=>Math.round(leftShared+inset+(rightShared-leftShared-2*inset)*i/(count-1)));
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
    candidates.push({y,tilt,score:median(values)*Math.sqrt(visible/count)/(1+Math.abs(y-hint)*.03)});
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
