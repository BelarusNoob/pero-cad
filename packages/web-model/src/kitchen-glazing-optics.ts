import sharp from 'sharp';

export type GlassQuad = readonly [readonly [number,number],readonly [number,number],
  readonly [number,number],readonly [number,number]];
type Raster = { data:Buffer;width:number;height:number;channels:number };
type Readout = { ratios:number[];strength:number };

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
function readMullions(quad:GlassQuad,panes:number,raster:Raster):Readout|undefined{
  const {data,width,height,channels}=raster;
  const distance=(from:number,to:number)=>Math.hypot(quad[from][0]-quad[to][0],quad[from][1]-quad[to][1]);
  const wide=Math.min(distance(0,1),distance(2,3)),tall=Math.min(distance(0,3),distance(1,2));
  if(wide<panes*25||tall<28||quad.some(([x,y])=>x<2||y<2||x>width-3||y>height-3)||
     quad[1][0]<=quad[0][0]||quad[2][0]<=quad[3][0]||quad[3][1]<=quad[0][1]||quad[2][1]<=quad[1][1])return;
  const pixel=(x:number,y:number)=>{
    const a=Math.floor(x),b=Math.floor(y),fx=x-a,fy=y-b;
    if(a<0||b<0||a>=width-1||b>=height-1)return;
    const start=(b*width+a)*channels,next=start+width*channels;
    return (data[start]*(1-fx)+data[start+channels]*fx)*(1-fy)+
      (data[next]*(1-fx)+data[next+channels]*fx)*fy;
  };
  const project=rectified(deepenRim(quad,wide,tall,pixel));
  if(!project)return;
  const sample=(u:number,v:number)=>pixel(...project(u,v));
  const n=Math.min(650,Math.round(wide*1.65)), bands=21;
  const radius=Math.min(.032,Math.max(.013,5/wide));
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
  const seams=peaks.slice(0,panes-1).map(peak=>(weighted(peak)-a)/(b-a)).sort((a,b)=>a-b);
  return {ratios:[0,...seams,1].slice(1).map((end,i)=>end-(seams[i-1]??0)),
    strength:peaks.slice(0,panes-1).reduce((sum,row)=>sum+row.score,0)/(panes-1)};
}

export async function measureGlassMullions(image:Buffer, normalized:GlassQuad, panes:number,verifiedRim=false):Promise<number[]|undefined>{
  if(!Number.isInteger(panes)||panes<2||panes>8)return;
  const {data,info:{width,height,channels}}=await sharp(image,{limitInputPixels:12_000_000}).rotate().greyscale().raw()
    .toBuffer({resolveWithObject:true});
  const raster={data,width,height,channels};
  const quad=normalized.map(([x,y])=>[x*width/1000,y*height/1000]) as unknown as GlassQuad;
  if(verifiedRim){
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
    return stable.map(share=>share/sum);
  }
  const primary=readMullions(quad,panes,raster);
  if(Math.abs(width-1000)<25&&Math.abs(height-1000)<25)return primary?.ratios;
  const native=readMullions(normalized,panes,raster);
  if(!native)return primary?.ratios;
  if(!primary)return native.ratios;
  const conflict=primary.ratios.some((value,index)=>Math.abs(value-native.ratios[index])>.023);
  if(!conflict)return primary.ratios;
  if(native.strength>primary.strength*1.16)return native.ratios;
  if(primary.strength>native.strength*1.16)return primary.ratios;
  // A valid-looking quadrilateral with competing units cannot define a physical mullion split.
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
