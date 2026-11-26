import sharp from 'sharp';
import type { SourceNote } from './reference-context.js';

export type GlassQuad = readonly [readonly [number,number],readonly [number,number],
  readonly [number,number],readonly [number,number]];
type Raster = { data:Buffer;width:number;height:number;channels:number };
type Readout = { ratios:number[];strength:number;centres:number[] };
type GlassSpan = [number,number];
export type GlassFrontEdges = { mullions:GlassSpan[]; left?:number; right?:number };
type GlassMeasurement = { ratios:number[]; edges?:GlassFrontEdges };

function rectified(quad:GlassQuad) {
  const [[x0,y0],[x1,y1],[x2,y2],[x3,y3]]=quad;
  const dx1=x1-x2,dx2=x3-x2,dy1=y1-y2,dy2=y3-y2,dx=x0-x1+x2-x3,dy=y0-y1+y2-y3;
  const det=dx1*dy2-dx2*dy1;
  if(Math.abs(det)<1)return;
  const g=(dx*dy2-dx2*dy)/det,h=(dx1*dy-dx*dy1)/det;
  if(Math.abs(g)>1||Math.abs(h)>1||1+g+h<=.2)return;
  return (u:number,v:number)=>{
    const scale=g*u+h*v+1;
    return [((x1-x0+g*x1)*u+(x3-x0+h*x3)*v+x0)/scale,
      ((y1-y0+g*y1)*u+(y3-y0+h*y3)*v+y0)/scale] as const;
  };
}

function median(values:number[]) {
  return values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
}

function photoSample({data,width,height,channels}:Raster,x:number,y:number){
  const a=Math.floor(x),b=Math.floor(y),fx=x-a,fy=y-b;
  if(a<0||b<0||a>=width-1||b>=height-1)return;
  const start=(b*width+a)*channels,next=start+width*channels;
  return (data[start]*(1-fx)+data[start+channels]*fx)*(1-fy)+
    (data[next]*(1-fx)+data[next+channels]*fx)*fy;
}

function registeredRim(quad:GlassQuad,raster:Raster):GlassQuad {
  const edge=(a:GlassQuad[number],b:GlassQuad[number],vertical:boolean,polarity:1|-1)=>{
    const along=vertical?1:0, normal=along^1;
    const pixel=(x:number,y:number)=>vertical?photoSample(raster,y,x):photoSample(raster,x,y);
    const peaks=Array.from({length:45},(_,i)=>{
      const t=.06+.88*i/44, x=a[along]+(b[along]-a[along])*t, y=a[normal]+(b[normal]-a[normal])*t;
      const candidates=Array.from({length:49},(_,j)=>{
        const at=y+(j-24)/8, lo=pixel(x,at-1),hi=pixel(x,at+1);
        return {at,strength:lo!==undefined&&hi!==undefined?(lo-hi)*polarity:0};
      });
      const strongest=candidates.reduce((u,v)=>u.strength>=v.strength?u:v);
      if(strongest.strength<14||Math.abs(strongest.at-y)>=2.8)return;
      const support=candidates.filter(c=>Math.abs(c.at-strongest.at)<1&&c.strength>=strongest.strength*.72);
      const weighted=support.reduce((sum,c)=>sum+c.at*c.strength,0)/support.reduce((sum,c)=>sum+c.strength,0);
      return {x,y:weighted};
    }).filter((p):p is {x:number;y:number}=>!!p);
    if(peaks.length<32)return;
    const slopes=peaks.flatMap((p,i)=>peaks.slice(i+1).flatMap(q=>q.x-p.x>(b[along]-a[along])*.30?[(q.y-p.y)/(q.x-p.x)]:[]));
    if(!slopes.length)return;
    const slope=median(slopes),offset=median(peaks.map(p=>p.y-slope*p.x));
    if(peaks.filter(p=>Math.abs(p.y-offset-slope*p.x)<=.85).length<32)return;
    return {slope,offset};
  };
  const top=edge(quad[0],quad[1],false,1), bottom=edge(quad[3],quad[2],false,-1);
  const left=edge(quad[0],quad[3],true,1), right=edge(quad[1],quad[2],true,-1);
  if(!top||!bottom)return quad;
  const intersection=(row:NonNullable<typeof top>,column:typeof left,fallbackX:number):readonly [number,number]=>{
    const x=column?(column.offset+column.slope*row.offset)/(1-column.slope*row.slope):fallbackX;
    return [x,row.offset+row.slope*x];
  };
  const registered:GlassQuad=[intersection(top,left,quad[0][0]),intersection(top,right,quad[1][0]),
    intersection(bottom,right,quad[2][0]),intersection(bottom,left,quad[3][0])];
  return registered.every(([x,y],i)=>Math.hypot(x-quad[i][0],y-quad[i][1])<=4)?registered:quad;
}

function deepenRim(quad:GlassQuad,wide:number,tall:number,sample:(x:number,y:number)=>number|undefined):GlassQuad {
  const samples=Array.from({length:21},(_,index)=>.06+.88*index/20);
  const find=(from:readonly [number,number],to:readonly [number,number],reach:number,vertical=false)=>{
    let best:{y0:number;y1:number;score:number}|undefined;
    const point=vertical?(y:number,x:number)=>sample(x,y):sample;
    for(let d0=-reach;d0<=reach;d0+=2)for(let d1=-reach;d1<=reach;d1+=2){
      const y0=from[1]+d0,y1=to[1]+d1;
      let total=0,support=0;
      for(const t of samples){
        const x=from[0]+(to[0]-from[0])*t,y=y0+(y1-y0)*t;
        const upper=point(x,y-4),middle=point(x,y),lower=point(x,y+4);
        if(upper===undefined||lower===undefined||middle===undefined)continue;
        const strength=Math.max(Math.min(upper,lower)-middle,Math.abs(upper-lower)*.8);
        if(strength>=18){support++;total+=Math.min(strength,65);}
      }
      if(support<samples.length*.69)continue;
      const score=total/samples.length-.035*(Math.abs(d0)+Math.abs(d1));
      if(!best||score>best.score)best={y0,y1,score};
    }
    return best&&best.score>=16?best:undefined;
  };
  const yReach=Math.min(54,Math.max(8,Math.round(tall*.46)));
  const upper=find(quad[0],quad[1],yReach),lower=find(quad[3],quad[2],yReach);
  const levels:GlassQuad=upper&&lower&&Math.min(lower.y0-upper.y0,lower.y1-upper.y1)>=tall*.55?
    [[quad[0][0],upper.y0],[quad[1][0],upper.y1],[quad[2][0],lower.y1],[quad[3][0],lower.y0]]:quad;
  const [tl,tr,br,bl]=levels, xReach=Math.min(27,Math.max(4,Math.round(wide*.09)));
  const flipped=([x,y]:readonly [number,number])=>[y,x] as const;
  const left=find(flipped(tl),flipped(bl),xReach,true),right=find(flipped(tr),flipped(br),xReach,true);
  if(!left||!right||Math.min(right.y0-left.y0,right.y1-left.y1)<wide*.80)return levels;
  return [[left.y0,tl[1]],[right.y0,tr[1]],[right.y1,br[1]],[left.y1,bl[1]]];
}

/** Search for continuous two-sided shadowed mullions inside an observed glass bank.
 *  The detector uses the expected pane count only to reject ambiguity. It does not space the panes. */
function readMullions(quad:GlassQuad,panes:number,raster:Raster,fixedPlane=false,radiusScale=1):Readout|undefined{
  const {width,height}=raster;
  const distance=(from:number,to:number)=>Math.hypot(quad[from][0]-quad[to][0],quad[from][1]-quad[to][1]);
  const wide=Math.min(distance(0,1),distance(2,3)),tall=Math.min(distance(0,3),distance(1,2));
  if(wide<panes*25||tall<28||quad.some(([x,y])=>x<2||y<2||x>width-3||y>height-3)||
     quad[1][0]<=quad[0][0]||quad[2][0]<=quad[3][0]||quad[3][1]<=quad[0][1]||quad[2][1]<=quad[1][1])return;
  const pixel=(x:number,y:number)=>photoSample(raster,x,y);
  const project=rectified(fixedPlane?quad:deepenRim(quad,wide,tall,pixel));
  if(!project)return;
  const sample=(u:number,v:number)=>pixel(...project(u,v));
  const n=Math.min(650,Math.round(wide*1.65)), bands=21;
  const radius=Math.min(.065,radiusScale*Math.min(.032,Math.max(.013,5/wide)));
  const profile=Array.from({length:n+1},(_,i)=>{
    const u=-.055+i/n*1.11;
    const scores:number[]=[];
    for(let row=0;row<bands;row++){
      const v=.13+.71*row/(bands-1),center=sample(u,v);
      const left=sample(u-radius,v),right=sample(u+radius,v);
      if(center!==undefined&&left!==undefined&&right!==undefined)scores.push(Math.min(left,right)-center);
    }
    const support=scores.filter(score=>score>=8).length/bands;
    return {u,score:scores.length===bands&&support>=.63?median(scores)*support:0};
  });
  const spacing=Math.min(.12,.39/panes);
  const peaks:typeof profile=[];
  for(const entry of profile.filter(entry=>entry.u>.10&&entry.u<.90).sort((a,b)=>b.score-a.score)){
    if(entry.score<8)break;
    if(peaks.every(p=>Math.abs(p.u-entry.u)>spacing))peaks.push(entry);
  }
  if(peaks.length<panes-1||peaks[panes-1]?.score>=peaks[panes-2].score*.78)return;
  const weighted=(peak:typeof profile[number])=>{
    const neighbors=profile.filter(item=>Math.abs(item.u-peak.u)<=.012&&item.score>peak.score*.55);
    const total=neighbors.reduce((sum,item)=>sum+item.score,0);
    return neighbors.reduce((sum,item)=>sum+item.u*item.score,0)/total;
  };
  const frame=(edge:number)=>profile.filter(item=>item.score>=12&&Math.abs(item.u-edge)<.045)
    .sort((a,b)=>b.score-a.score)[0];
  const left=frame(0),right=frame(1);
  const a=left&&right?weighted(left):0,b=left&&right?weighted(right):1;
  const centres=peaks.slice(0,panes-1).map(weighted).sort((a,b)=>a-b);
  const seams=centres.map(centre=>(centre-a)/(b-a));
  return {ratios:[0,...seams,1].slice(1).map((end,i)=>end-(seams[i-1]??0)),
    strength:peaks.slice(0,panes-1).reduce((sum,row)=>sum+row.score,0)/(panes-1),centres};
}

function readGlassEdges(quad:GlassQuad, raster:Raster, centres:readonly number[]):GlassFrontEdges|undefined {
  const project=rectified(quad);
  if(!project)return;
  const sample=(u:number,v:number)=>photoSample(raster,...project(u,v));
  const span=Math.min(quad[1][0]-quad[0][0],quad[2][0]-quad[3][0]);
  const radius=1.15/span;
  function edge(u:number,sign:-1|1,from:number,to:number,count:number){
    return Array.from({length:count},(_,i)=>{
      const v=from+(to-from)*(i+.5)/count;
      const a=sample(u-radius,v),b=sample(u+radius,v);
      return a===undefined||b===undefined?0:(b-a)*sign;
    });
  }
  function peaks(sign:-1|1){
    const count=Math.ceil(span*4);
    const values=Array.from({length:count+1},(_,i)=>{
      const u=i/count, votes=edge(u,sign,.13,.86,27);
      const coverage=votes.filter(value=>value>=7).length/votes.length;
      const sections=[0,9,18].filter(first=>votes.slice(first,first+9).filter(v=>v>=7).length>=5).length;
      const outside=[edge(u,sign,-.19,-.04,9),edge(u,sign,1.04,1.19,9)].map(median);
      const sharpness=median(votes);
      const extended=outside.every(value=>value>=Math.max(8,sharpness*.58));
      return {u,score:sections>=2&&coverage>=.64&&!extended?sharpness*coverage:0};
    });
    const result:typeof values=[];
    for(const item of [...values].sort((a,b)=>b.score-a.score)){
      if(item.score<7)break;
      if(!result.some(old=>Math.abs(old.u-item.u)<2.25/span)){
        const support=values.filter(v=>Math.abs(v.u-item.u)<=.6/span&&v.score>=item.score*.78);
        const u=support.reduce((sum,v)=>sum+v.u*v.score,0)/support.reduce((sum,v)=>sum+v.score,0);
        result.push({...item,u});
      }
    }
    return result;
  }
  const fall=peaks(-1),rise=peaks(1), mullions:GlassSpan[]=[];
  for(const [i,centre] of centres.entries()){
    const clear=Math.min(centre-(centres[i-1]??0),(centres[i+1]??1)-centre);
    const reach=Math.min(.044,clear*.18), maxWidth=Math.min(.068,clear*.24);
    const low=fall.find(value=>value.u>=centre-reach&&value.u<=centre+radius);
    if(!low)return;
    const candidates=rise.filter(value=>value.u>=Math.max(centre-radius,low.u+2.3/span)&&value.u<=low.u+maxWidth&&value.u<=centre+reach);
    const strongest=candidates[0];
    if(!strongest)return;
    // A step within the metallic moulding can have more contrast than the glass-facing edge.
    // Prefer the outside step when it is also visible as a continuous edge.
    const high=candidates.filter(value=>value.score>=Math.max(12,strongest.score*.67)).sort((a,b)=>b.u-a.u)[0]??strongest;
    mullions.push([low.u,high.u]);
  }
  if(mullions.some(([low,high],i)=>low-(mullions[i-1]?.[1]??0)<.069||high>=.96))return;
  const outerReach=Math.min(.056,Math.max(...mullions.map(([a,b])=>b-a))*1.5);
  const left=rise.filter(item=>item.u>=1.4/span&&item.u<=outerReach&&item.score>=12).sort((a,b)=>b.u-a.u)[0]?.u;
  const right=fall.find(item=>item.u<=1-1.4/span&&item.u>=1-outerReach)?.u;
  return {mullions,left,right};
}

export async function measureGlassMullionProfile(image:Buffer, normalized:GlassQuad, panes:number,verifiedRim=false):Promise<GlassMeasurement|undefined>{
  if(!Number.isInteger(panes)||panes<2||panes>8)return;
  const {data,info:{width,height,channels}}=await sharp(image,{limitInputPixels:12_000_000}).rotate().greyscale().raw()
    .toBuffer({resolveWithObject:true});
  const raster={data,width,height,channels};
  const quad=normalized.map(([x,y])=>[x*width/1000,y*height/1000]) as unknown as GlassQuad;
  if(verifiedRim){
    const front=registeredRim(quad,raster);
    for(const radiusScale of [1,1.8,2.5]){
      const fixed=readMullions(front,panes,raster,true,radiusScale);
      const edges=fixed&&readGlassEdges(front,raster,fixed.centres);
      if(edges&&fixed)return {ratios:fixed.ratios,edges};
    }
    const uncertainty=Math.max(2,Math.min(4,height*.005));
    const shifts=[[0,0],[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[1,1],[-1,1],[1,-1],[-1.8,1.2],[1.2,-1.8]];
    const attempts=shifts.flatMap(([top,bottom])=>{
      const band=quad.map(([x,y],i)=>[x,y+(i<2?top:bottom)*uncertainty]) as unknown as GlassQuad;
      const found=readMullions(band,panes,raster);return found?[found.ratios]:[];
    });
    if(attempts.length<5)return;
    const stable=attempts[0].map((_,i)=>median(attempts.map(found=>found[i])));
    if(attempts.filter(found=>found.every((share,i)=>Math.abs(share-stable[i])<.029)).length<5)return;
    const sum=stable.reduce((a,b)=>a+b,0);
    return {ratios:stable.map(share=>share/sum)};
  }
  const primary=readMullions(quad,panes,raster);
  if(Math.abs(width-1000)<25&&Math.abs(height-1000)<25)return primary;
  const native=readMullions(normalized,panes,raster);
  if(!native)return primary;
  if(!primary)return native;
  const conflict=primary.ratios.some((value,index)=>Math.abs(value-native.ratios[index])>.023);
  if(!conflict)return primary;
  if(native.strength>primary.strength*1.16)return native;
  if(primary.strength>native.strength*1.16)return primary;
  // A valid-looking quadrilateral with competing units cannot define a physical mullion split.
}

export async function measureGlassMullions(image:Buffer, normalized:GlassQuad, panes:number,verifiedRim=false){
  return (await measureGlassMullionProfile(image,normalized,panes,verifiedRim))?.ratios;
}

export function specifiedGlazingFrame(brief:string,notes:readonly SourceNote[]) {
  const written=[brief,...notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements)];
  const frame=/(?:алюминиев\p{L}*\s+(?:рам|профил)|(?:рам|профил)\p{L}*\s+(?:(?:из\s+)?алюмини|витрин|остекл|стеклян)|glass\s+frame)/iu;
  const unrelated=/подсветк|светодиод|светильник|\bled\b|ручк|цокол|плинтус/iu;
  const lines=written.flatMap(text=>text.split(/[;!?\n]|\.(?!\d)/u)).filter(line=>frame.test(line)&&!unrelated.test(line));
  const form=/(?:ширин\p{L}*[^\d,;]{0,55}|(?:рам|профил|frame)\p{L}*\s*)[:=—–-]?\s*(\d+(?:[.,]\d+)?)\s*мм(?!\p{L})/iu;
  const dimensions=lines.flatMap(line=>{
    const match=form.exec(line);
    return match&&!/^\s*(?:глубин|толщин|высот)/iu.test(line)?[Number(match[1].replace(',','.'))]:[];
  });
  for(const note of notes)if(note.role==='specification')for(const {label,mm} of note.measured)
    if(frame.test(label)&&!unrelated.test(label)&&/ширин/iu.test(label)&&!/глубин|высот|толщин/iu.test(label))dimensions.push(mm);
  const widths=new Set(dimensions.filter(mm=>Number.isFinite(mm)&&mm>=4));
  return { width:widths.size===1?[...widths][0]:undefined,
    locked:widths.size>0||lines.some(line=>/артикул|\bsku\b|код\s+профил/iu.test(line)) };
}

type DoorField = {type:'drawer-stack'|'door';drawers?:number;relativeWidth:number};
function readLowerFields(quad:GlassQuad,raster:Raster,expected:number):DoorField[]|undefined {
  const {data,width,height,channels}=raster;
  if(quad.some(([x,y])=>x<2||x>width-3||y<2||y>height-3))return;
  const span=Math.hypot(quad[1][0]-quad[0][0],quad[1][1]-quad[0][1]);
  const lower=Math.hypot(quad[3][0]-quad[0][0],quad[3][1]-quad[0][1]);
  if(span<125||lower<45||span<lower)return;
  const project=rectified(quad);
  if(!project)return;
  const at=(u:number,v:number)=>{
    const [x,y]=project(u,v);
    const a=Math.round(x),b=Math.round(y);
    return a<0||a>=width||b<0||b>=height?0:data[(b*width+a)*channels];
  };
  const qualities=(scores:number[],min:number)=>{
    const support=scores.filter(n=>n>=min).length/scores.length;
    return support>=.68?median(scores)*support:0;
  };
  const n=Math.min(650,Math.round(span*1.7)), components: {u:number;score:number}[]=[];
  const radius=Math.min(.022,Math.max(.007,3.1/span));
  for(let i=0;i<=n;i++){
    const u=.06+.88*i/n, scores=[];
    for(let y=0;y<=20;y++){
      const v=.061+.37*y/20,left=at(u-radius,v),right=at(u+radius,v);
      scores.push(Math.abs(left-right)<25?Math.min(left,right)-at(u,v):0);
    }
    const score=qualities(scores,18);
    if(score>=20)components.push({u,score});
  }
  const found:typeof components=[];
  for(const next of components.sort((a,b)=>b.score-a.score))
    if(found.every(item=>Math.abs(item.u-next.u)>=.062))found.push(next);
  if(found.length<2||found.length>12)return;
  const edges=[0,...found.map(item=>item.u).sort((a,b)=>a-b),1];
  const fields=edges.slice(1).map((end,index):DoorField=>{
    const start=edges[index], peaks:{v:number;score:number}[]=[];
    for(let i=0;i<=Math.round(lower);i++){
      const v=.22+.53*i/Math.round(lower), radius=Math.max(.013,2.4/lower), values=[];
      for(let j=0;j<=16;j++){
        const u=start+(end-start)*(.18+.64*j/16),up=at(u,v-radius),down=at(u,v+radius);
        values.push(Math.abs(up-down)<18?Math.min(up,down)-at(u,v):0);
      }
      const score=qualities(values,22);
      if(score>=25)peaks.push({v,score});
    }
    const seams:number[]=[];
    for(const row of peaks.sort((a,b)=>b.score-a.score))
      if(seams.every(v=>Math.abs(v-row.v)>.08))seams.push(row.v);
    return seams.length?{type:'drawer-stack',drawers:seams.length+1,relativeWidth:Math.round((end-start)*1000)}:
      {type:'door',relativeWidth:Math.round((end-start)*1000)};
  });
  if(fields.reduce((sum,row)=>sum+(row.drawers??0),0)!==expected)return;
  return fields;
}

/** Read straight lower panel seams from a localized drafted perspective. The written count vetoes false splits. */
export async function measureDrawnLowerFields(image:Buffer,quad:GlassQuad,count:number) {
  const {data,info:{width,height,channels}}=await sharp(image,{limitInputPixels:12_000_000}).rotate().greyscale().raw()
    .toBuffer({resolveWithObject:true});
  const normalized=quad.map(([x,y])=>[x*width/1000,y*height/1000]) as unknown as GlassQuad;
  const a=readLowerFields(normalized,{data,width,height,channels},count);
  const b=readLowerFields(quad,{data,width,height,channels},count);
  if(a&&b&&(a.length!==b.length||a.some((field,i)=>field.type!==b[i].type||Math.abs(field.relativeWidth-b[i].relativeWidth)>20)))return;
  return a??b;
}
