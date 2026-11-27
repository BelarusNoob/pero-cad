import sharp from 'sharp';
import { openCv } from './facade-line-plane.js';
import { rectifyPhotoQuad } from './photo-dimension-scale.js';
import type { PhotoQuad } from './photo-dimension-perception.js';
import { openShelvingSchema, type OpenShelving } from './open-shelving-definition.js';

type Point = [number, number];
type Line = { at: number; slope: number; low: number; high: number };
type Family = { offset: number; taper: number };
type Edge = { at: number; confidence: number; polarity: number };
type Strip = { low: number; high: number; confidence: number; joint?: number; paired?: true };
type Raster = { width: number; height: number; luma: Float32Array; rgb: Buffer; channels: number; quad: PhotoQuad };

const median = (numbers: readonly number[]) => [...numbers].sort((a,b) => a-b)[Math.floor(numbers.length/2)];
const clamp = (n:number, low:number, high:number) => Math.max(low,Math.min(high,n));
const span = ({low,high}: Line) => high-low;
const middle = ({low,high}: Strip) => (low+high)/2;
const frontScore = (strip:Strip) => strip.confidence+(strip.joint??0);

// Inverse of the photo-to-plane map, so the optical samples are still taken from the source photograph.
function sourceProjection(quad: PhotoQuad) {
  const [[x0,y0],[x1,y1],[x2,y2],[x3,y3]] = quad;
  const dx1=x1-x2, dx2=x3-x2, dx3=x0-x1+x2-x3;
  const dy1=y1-y2, dy2=y3-y2, dy3=y0-y1+y2-y3;
  const determinant=dx1*dy2-dx2*dy1;
  const g=(dx3*dy2-dx2*dy3)/determinant, h=(dx1*dy3-dx3*dy1)/determinant;
  return (u: number,v: number): Point => {
    const divisor = 1+g*u+h*v;
    return [(x0+(x1-x0+g*x1)*u+(x3-x0+h*x3)*v)/divisor,
      (y0+(y1-y0+g*y1)*u+(y3-y0+h*y3)*v)/divisor];
  };
}

async function samplePhoto(image: Buffer, normalized: PhotoQuad): Promise<Raster> {
  const {data,info}=await sharp(image,{limitInputPixels:40_000_000}).rotate().removeAlpha()
    .resize({width:960,height:960,fit:'inside',withoutEnlargement:true}).raw().toBuffer({resolveWithObject:true});
  const {width,height,channels}=info;
  const luma=new Float32Array(width*height);
  for(let i=0;i<luma.length;i++){
    const c=i*channels;
    luma[i]=channels>=3?.2126*data[c]+.7152*data[c+1]+.0722*data[c+2]:data[c];
  }
  return {width,height,luma,rgb:data,channels,quad:normalized.map(([x,y]):Point=>[x*width/1000,y*height/1000]) as PhotoQuad};
}

function sampler(photo: Raster, quad=photo.quad) {
  const project=sourceProjection(quad);
  return (x:number,y:number) => {
    const [u,v]=project(x,y), px=Math.floor(u), py=Math.floor(v);
    if(px<0||py<0||px+1>=photo.width||py+1>=photo.height)return;
    const du=u-px,dv=v-py,i=py*photo.width+px;
    return (1-dv)*(photo.luma[i]*(1-du)+photo.luma[i+1]*du)+
      dv*(photo.luma[i+photo.width]*(1-du)+photo.luma[i+photo.width+1]*du);
  };
}

async function photographedLines(photo:Raster) {
  const {cv}=await openCv();
  const rectify=rectifyPhotoQuad(photo.quad);
  const lines: [Line[],Line[]]=[[],[]];
  if(!rectify)return lines;
  const gray=cv.matFromArray(photo.height,photo.width,cv.CV_8UC1,Uint8Array.from(photo.luma)), edges=new cv.Mat(), segments=new cv.Mat();
  try {
    cv.GaussianBlur(gray,gray,new cv.Size(3,3),.5);
    for(const [low,high] of [[15,43],[27,72]]){
      cv.Canny(gray,edges,low,high,3,true);
      cv.HoughLinesP(edges,segments,1,Math.PI/360,27,Math.max(18,Math.max(photo.width,photo.height)*.033),9);
      for(let i=0;i<segments.data32S.length;i+=4){
        const [x,y,X,Y]=segments.data32S.subarray(i,i+4), a=rectify([x,y]), b=rectify([X,Y]);
        if(!a||!b)continue;
        const axis=Math.abs(a[0]-b[0])>Math.abs(a[1]-b[1])?1:0;
        const along=axis^1, slope=(b[axis]-a[axis])/(b[along]-a[along]);
        const at=a[axis]+(.5-a[along])*slope, start=Math.min(a[along],b[along]), end=Math.max(a[along],b[along]);
        if(Math.abs(slope)>.43 || at<-.235 || at>1.275 || end<=.01 || start>=.99)continue;
        const line={at,slope,low:Math.max(-.14,start),high:Math.min(1.18,end)};
        if(span(line)>.1)lines[axis].push(line);
      }
    }
  } finally { segments.delete();edges.delete();gray.delete(); }
  return lines;
}

function fittedFamilies(lines:readonly Line[],minimumSpan=.42): Family[] {
  const strong=[...lines].filter(line=>span(line)>=minimumSpan).sort((a,b)=>span(b)-span(a));
  const unique: Line[]=[];
  for(const line of strong){
    if(!unique.some(other=>Math.abs(other.at-line.at)<.012 && Math.abs(other.slope-line.slope)<.019))unique.push(line);
    if(unique.length===60)break;
  }
  const fits:{offset:number;taper:number;score:number;inliers:Line[]}[]=[];
  for(const [i,a] of unique.entries())for(const b of unique.slice(i+1)){
    if(Math.abs(a.at-b.at)<.30)continue;
    const taper=(a.slope-b.slope)/(a.at-b.at);
    if(Math.abs(taper)>.48)continue;
    const offset=a.slope-taper*a.at;
    const inliers=unique.filter(line=>Math.abs(line.slope-offset-taper*line.at)<.012);
    const bands=new Map<number,number>();
    for(const line of inliers){
      const bin=Math.round(line.at/.046), coverage=span(line);
      bands.set(bin,Math.max(bands.get(bin)??0,coverage**2));
    }
    const extent=Math.max(...inliers.map(line=>line.at))-Math.min(...inliers.map(line=>line.at));
    const score=[...bands.values()].reduce((sum,weight)=>sum+weight,0)*Math.min(extent,1);
    if(inliers.length>=4)fits.push({offset,taper,score,inliers});
  }
  const families:Family[]=[];
  for(const fit of fits.sort((a,b)=>b.score-a.score)){
    const mean=fit.inliers.reduce((sum,line)=>sum+line.at,0)/fit.inliers.length;
    const angle=fit.inliers.reduce((sum,line)=>sum+line.slope,0)/fit.inliers.length;
    const weight=fit.inliers.reduce((sum,line)=>sum+(line.at-mean)**2,0);
    const taper=fit.inliers.reduce((sum,line)=>sum+(line.at-mean)*(line.slope-angle),0)/weight;
    const offset=angle-taper*mean;
    if(!families.some(old=>Math.abs(old.offset-offset)<.013&&Math.abs(old.offset+old.taper-offset-taper)<.017))
      families.push({offset,taper});
    if(families.length===7)break;
  }
  return families;
}

function projectiveSlope(family:Family, centre:number){return family.offset+family.taper*centre;}

function edgeScan(
  sample:ReturnType<typeof sampler>, axis:0|1, start:number,end:number, length:readonly [number,number],
  family:Family={offset:0,taper:0}, radius=.003, minimumSupport=.45,
) {
  const lo=length[0],hi=length[1], count=54, steps=Math.ceil((end-start)/.0014), peaks:Edge[]=[];
  const values=Array.from({length:steps+1},(_,i)=>{
    const at=start+i*(end-start)/steps, slope=projectiveSlope(family,at);
    let light=0,dark=0,positive=0,negative=0;
    for(let j=0;j<count;j++){
      const along=lo+(hi-lo)*(j+.5)/count, normal=at+(along-.5)*slope;
      const before=axis===1?sample(along,normal-radius):sample(normal-radius,along);
      const after=axis===1?sample(along,normal+radius):sample(normal+radius,along);
      if(before===undefined||after===undefined)continue;
      const change=after-before;
      light+=clamp(change,0,32);dark+=clamp(-change,0,32);
      if(change>4)positive++;
      if(change< -4)negative++;
    }
    const polarity=positive>negative?1:-1, coverage=(polarity===1?positive:negative)/count;
    const power=(polarity===1?light:dark)/count;
    return {at,polarity,confidence:coverage>=minimumSupport?power*coverage:0};
  });
  for(const peak of values.sort((a,b)=>b.confidence-a.confidence)){
    if(peak.confidence<2.2)break;
    if(!peaks.some(old=>Math.abs(old.at-peak.at)<Math.max(.003,radius*1.3)))peaks.push(peak);
  }
  return peaks.sort((a,b)=>a.at-b.at);
}

function reversedEdges(peaks:readonly Edge[], min:number,max:number, polarity=1):Strip[] {
  const result:Strip[]=[];
  for(const [i,first] of peaks.entries()){
    if(first.polarity!==polarity)continue;
    for(const second of peaks.slice(i+1)){
      const thickness=second.at-first.at;
      if(thickness>max)break;
      if(second.polarity===polarity||thickness<min)continue;
      result.push({low:first.at,high:second.at,confidence:Math.min(first.confidence,second.confidence)});
    }
  }
  return result;
}

function strongestDisjoint(strips:readonly Strip[],width:number,score=(strip:Strip)=>strip.confidence) {
  const winners:Strip[]=[];
  for(const strip of [...strips].sort((a,b)=>score(b)-score(a))){
    if(!winners.some(prev=>Math.abs(middle(strip)-middle(prev))<width||strip.high>prev.low&&prev.high>strip.low))winners.push(strip);
  }
  return winners.sort((a,b)=>a.low-b.low);
}

function lineAt(family:Family, at:number) {
  const slope=projectiveSlope(family,at);
  return { at:at-slope*.5,slope };
}

function intersection(xLine:ReturnType<typeof lineAt>, yLine:ReturnType<typeof lineAt>):Point{
  const x=(xLine.at+xLine.slope*yLine.at)/(1-xLine.slope*yLine.slope);
  return [x,yLine.at+yLine.slope*x];
}

function bestEdge(edges:readonly Edge[],lo:number,hi:number,polarity?:number) {
  return edges.filter(edge=>edge.at>=lo&&edge.at<=hi&&(polarity===undefined||edge.polarity===polarity))
    .sort((a,b)=>b.confidence-a.confidence)[0];
}

type Rails=NonNullable<ReturnType<typeof locatedRails>>;
const atAlong=(line:Pick<Line,'at'|'slope'>,along:number)=>line.at+(along-.5)*line.slope;

function locatedRails(photo:Raster,horizontal:Family,rows:number) {
  const sample=sampler(photo);
  const edges=edgeScan(sample,1,-.205,1.245,[.075,.925],horizontal,.003,.44);
  const bands=strongestDisjoint(reversedEdges(edges,.006,.086).filter(band=>band.confidence>=8),.047);
  if(rows<2)return;
  const inner=bands.filter(band=>middle(band)>.117&&middle(band)<.885)
    .sort((a,b)=>b.confidence-a.confidence).slice(0,rows-1).sort((a,b)=>a.low-b.low);
  if(inner.length!==rows-1)return;
  const topInside=bestEdge(edges,-.12,Math.min(.23,inner[0].low-.051),-1);
  const topOutside=topInside&&bestEdge(edges,Math.max(-.17,topInside.at-.125),topInside.at-.009);
  const bottomSearch=Math.max(rows===2?.68:.766,inner.at(-1)!.high+.069);
  // A specular transition on the shelf's upper surface may be immediately
  // followed by an opposite rim. The physical outside edge is the remote one.
  const floor=edges.flatMap(edge=>{
    if(edge.at<bottomSearch||edge.at>1.15||edge.polarity!==1||edge.confidence<8)return [];
    const outside=bestEdge(edges,edge.at+.029,Math.min(1.235,edge.at+.132));
    return outside&&outside.confidence>=7?[{inside:edge,outside,score:Math.min(edge.confidence,outside.confidence)+outside.confidence*.35}]:[];
  }).sort((a,b)=>b.score-a.score)[0];
  const bottomInside=floor?.inside, bottomOutside=floor?.outside;
  if(!topOutside||!topInside||!bottomInside||!bottomOutside)return;
  if(bottomInside.at<=inner.at(-1)!.high+.012||topInside.at>=inner[0].low-.012)return;
  const score=(inner.reduce((sum,panel)=>sum+panel.confidence,0)/inner.length)+
    Math.min(topInside.confidence,topOutside.confidence)*.45+floor!.score*.38;
  return {inner,topInside:topInside.at,topOutside:topOutside.at,bottomInside:bottomInside.at,bottomOutside:bottomOutside.at,score};
}

function railEnds(rowEdges:readonly Line[],horizontal:Family,left:boolean,marks:readonly number[]) {
  return marks.flatMap(y=>{
    const members=rowEdges.filter(line=>Math.abs(line.at-y)<.013&&
      Math.abs(line.slope-projectiveSlope(horizontal,line.at))<.017&&span(line)>.47);
    return members.flatMap(line=>{
      const u=left?line.low:line.high;
      return [{y:atAlong(line,u),u}];
    });
  });
}

function sideLine(
  lines:readonly Line[], rowEdges:readonly Line[], horizontal:Family, side:'left'|'right', marks:readonly number[],
  projectedEnds:boolean,
) {
  const left=side==='left';
  // A real front side bounds the panel ends at their own image coordinates.
  const ends=projectedEnds?railEnds(rowEdges,horizontal,left,marks):marks.flatMap(y=>{
    const members=rowEdges.filter(line=>Math.abs(line.at-y)<.013&&
      Math.abs(line.slope-projectiveSlope(horizontal,line.at))<.017&&span(line)>.47);
    return members.length?[{y,u:Math[left?'min':'max'](...members.map(line=>left?line.low:line.high))}]:[];
  });
  if(ends.length<2)return;
  return lines.filter(line=>span(line)>.27&&Math.abs(line.at-(left?0:1))<.17&&Math.abs(line.slope)<.18)
    .map(line=>{
      const offsets=ends.map(({u,y})=>(left?1:-1)*(u-line.at-(y-.5)*line.slope));
      const centre=median(offsets);
      const errors=offsets.map(value=>value<-.013?(-value-.013)*3:Math.abs(value-.019));
      const error=median(errors);
      return {line,score:error+Math.max(0,centre-.081)*2-.008*Math.min(span(line),1)};
    }).sort((a,b)=>a.score-b.score)[0]?.line;
}

function projectiveSides(photo:Raster,lines:[Line[],Line[]],horizontal:Family,rails:Rails,marks:readonly number[]) {
  const verticals=lines[0].filter(line=>{
    const v=(line.low+line.high)/2, x=atAlong(line,v);
    return line.at>.09&&line.at<.93 &&
      v>atAlong({at:rails.topInside,slope:projectiveSlope(horizontal,rails.topInside)},x)+.025 &&
      v<atAlong({at:rails.bottomInside,slope:projectiveSlope(horizontal,rails.bottomInside)},x)-.025;
  });
  const families=fittedFamilies(verticals,.17);
  const sample=sampler(photo);
  const top=lineAt(horizontal,rails.topOutside), bottom=lineAt(horizontal,rails.bottomOutside);
  function candidates(vertical:Family,left:boolean) {
    const ends=railEnds(lines[1],horizontal,left,marks);
    if(ends.length<2)return [];
    const sign=left?1:-1, near=left?0:1;
    const rims=[];
    for(let i=-100;i<=100;i++){
      const at=near+i*.002, slope=projectiveSlope(vertical,at);
      const side=lineAt(vertical,at),low=intersection(side,top)[1],high=intersection(side,bottom)[1];
      if(!(high-low>.42&&low<.35&&high>.57))continue;
      const offsets=ends.map(pin=>sign*(pin.u-atAlong({at,slope},pin.y)));
      const central=median(offsets);
      if(central<-.018||central>.115)continue;
      const fit=median(offsets.map(d=>d<-.016?2*(-d-.016):Math.abs(d-.024)));
      if(fit>.075)continue;
      const strength=[0,0], struck=[0,0], sections=[[0,0],[0,0]];
      for(let j=0;j<54;j++){
        const y=low+(high-low)*(.08+.84*(j+.5)/54),x=atAlong({at,slope},y);
        const a=sample(x-.0028,y),b=sample(x+.0028,y);
        if(a===undefined||b===undefined||Math.abs(b-a)<3)continue;
        const polarity=b>a?1:0;
        strength[polarity]+=Math.min(28,Math.abs(b-a));
        struck[polarity]++;
        sections[j<27?0:1][polarity]++;
      }
      const index=strength[0]>strength[1]?0:1;
      if(struck[index]<25||sections.some(count=>count[index]<9))continue;
      const visible=strength[index]*struck[index]/(54*54);
      const score=visible-60*fit-80*Math.max(0,central-.062);
      rims.push({line:{at,slope,low,high},score,fit,visible});
    }
    return rims.filter(rim=>rim.visible>2.4).sort((a,b)=>b.score-a.score).slice(0,5);
  }
  const choices=families.slice(0,5).flatMap(vertical=>{
    const left=candidates(vertical,true),right=candidates(vertical,false);
    return left.flatMap(a=>right.flatMap(b=>{
      if(b.line.at-a.line.at<.60)return [];
      return [{left:a.line,right:b.line,score:a.score+b.score}];
    }));
  });
  const observed=choices.sort((a,b)=>b.score-a.score)[0];
  if(observed)return observed;
  // The brighter inner edge of a side can outrank its outside corner, while
  // two dark faces meeting at the other side provide little tonal contrast.
  // Use the common direction of visible uprights and require both real edges
  // of each side before accepting those corners as the front-plane datum.
  for(const vertical of families.slice(0,5)){
    const sideRims=([0,1] as const).map(near=>{
      const sign=near===0?-1:1;
      const rise=intersection(lineAt(vertical,near),bottom)[1]-intersection(lineAt(vertical,near),top)[1];
      const start=intersection(lineAt(vertical,near),top)[1];
      if(rise<.55)return;
      const signal=edgeScan(sample,0,near-.145,near+.145,[start+rise*.14,start+rise*.78],vertical,.0027,.39);
      const inside=signal.filter(edge=>edge.polarity===sign&&edge.confidence>=9&&Math.abs(edge.at-near)<.11);
      const external=signal.flatMap(edge=>{
        const internal=inside.filter(candidate=>{
          const thickness=sign*(edge.at-candidate.at);
          return thickness>=.011&&thickness<=.107;
        }).sort((a,b)=>b.confidence-a.confidence)[0];
        if(!internal||edge.confidence<4)return [];
        const slope=projectiveSlope(vertical,edge.at);
        const hough=lines[0].filter(line=>Math.abs(line.slope-slope)<.02&&Math.abs(line.at-edge.at)<.009&&span(line)>.26)
          .sort((a,b)=>span(b)-span(a))[0];
        return hough||edge.confidence>=8?[{edge,score:edge.confidence+internal.confidence*.4+(hough?Math.min(span(hough),.7)*10:0)}]:[];
      }).sort((a,b)=>b.score-a.score)[0];
      if(!external)return;
      const at=external.edge.at, slope=projectiveSlope(vertical,at);
      const bound=lineAt(vertical,at);
      return {at,slope,low:intersection(bound,top)[1],high:intersection(bound,bottom)[1]};
    });
    const [left,right]=sideRims;
    if(left&&right&&right.at-left.at>.68)return {left,right,score:rails.score};
  }
}

function floorAtSide(photo:Raster,horizontal:Family,rails:NonNullable<ReturnType<typeof locatedRails>>,side:Line,sign:1|-1) {
  const near=side.at+(rails.bottomOutside-.5)*side.slope;
  const u: [number,number]=[near+sign*.004,near+sign*.018].sort((a,b)=>a-b) as [number,number];
  return edgeScan(sampler(photo),1,rails.bottomOutside-.014,Math.min(1.26,rails.bottomOutside+.063),u,horizontal,.0028,.5);
}

function refineSideLine(photo:Raster,side:Line,top:number,bottom:number):Line {
  const sample=sampler(photo), height=bottom-top;
  if(height<.5)return side;
  let best:{line:Line;score:number}|undefined;
  for(let di=-5;di<=5;di++)for(let ds=-9;ds<=9;ds++){
    const at=side.at+di*.0018, slope=side.slope+ds*.0072;
    let pos=0,neg=0,pc=0,nc=0;
    for(let i=0;i<58;i++){
      const y=top+height*(.08+.83*(i+.5)/58), x=at+(y-.5)*slope;
      const left=sample(x-.0026,y),right=sample(x+.0026,y);
      if(left===undefined||right===undefined)continue;
      const change=right-left;
      pos+=clamp(change,0,26);neg+=clamp(-change,0,26);
      if(change>4)pc++;
      if(change< -4)nc++;
    }
    const strength=Math.max(pos*pc,neg*nc)/(58*58);
    const score=strength-Math.abs(di)*.16-Math.abs(ds)*.04;
    if(Math.max(pc,nc)>=37&&(!best||score>best.score))best={line:{...side,at,slope},score};
  }
  return best?.line??side;
}

async function photographedFrame(image:Buffer,guide:PhotoQuad,rows:number,projectedEnds:boolean) {
  const photo=await samplePhoto(image,guide), lines=await photographedLines(photo);
  const frames=fittedFamilies(lines[1]).flatMap(horizontal=>{
    const rails=locatedRails(photo,horizontal,rows);
    if(!rails)return [];
    const marks=[rails.topInside,...rails.inner.flatMap(band=>[band.low,band.high]),rails.bottomInside];
    const projective=projectedEnds&&projectiveSides(photo,lines,horizontal,rails,marks);
    if(projective)return [{horizontal,rails,left:projective.left,right:projective.right,projective:true}];
    const left=sideLine(lines[0],lines[1],horizontal,'left',marks,projectedEnds),
      right=sideLine(lines[0],lines[1],horizontal,'right',marks,projectedEnds);
    return left&&right&&right.at-left.at>=.6?[{horizontal,rails,left,right,projective:false}]:[];
  }).sort((a,b)=>b.rails.score-a.rails.score);
  const best=frames[0];
  if(!best)return;
  const {horizontal,rails,left:foundLeft,right:foundRight}=best;
  const left=best.projective?foundLeft:refineSideLine(photo,foundLeft,rails.topOutside,rails.bottomOutside),
    right=best.projective?foundRight:refineSideLine(photo,foundRight,rails.topOutside,rails.bottomOutside);
  const project=sourceProjection(photo.quad);
  const x=(line:Line)=>({at:line.at-.5*line.slope,slope:line.slope});
  const l=floorAtSide(photo,horizontal,rails,left,1), r=floorAtSide(photo,horizontal,rails,right,-1);
  const foot=l.flatMap(a=>r.filter(b=>a.polarity===b.polarity&&Math.abs(a.at-b.at)<.009)
    .map(b=>({at:(a.at+b.at)/2,confidence:Math.min(a.confidence,b.confidence)})))
    .filter(edge=>edge.confidence>=7&&Math.abs(edge.at-rails.bottomOutside)<.048)
    .sort((a,b)=>b.confidence-a.confidence)[0];
  const top=lineAt(horizontal,rails.topOutside), bottom=lineAt(horizontal,foot?.at??rails.bottomOutside);
  const frame=[intersection(x(left),top),intersection(x(right),top),intersection(x(right),bottom),intersection(x(left),bottom)];
  const quad=frame.map(([u,v])=>project(u,v)) as PhotoQuad;
  return {photo,quad,rails};
}

function frontChroma(photo:Raster,quad:PhotoQuad) {
  const project=sourceProjection(quad);
  return (x:number,y:number):Point|undefined => {
    if(photo.channels<3)return;
    const [u,v]=project(x,y), px=Math.round(u),py=Math.round(v);
    if(px<0||py<0||px>=photo.width||py>=photo.height)return;
    const i=(py*photo.width+px)*photo.channels, r=photo.rgb[i],g=photo.rgb[i+1], b=photo.rgb[i+2];
    return [(r-g)/(r+g+b+45),(g-b)/(r+g+b+45)];
  };
}

function dividerStrips(
  sample:ReturnType<typeof sampler>,chroma:ReturnType<typeof frontChroma>,
  rails:readonly Strip[], side:[number,number], row:[number,number], above:number,
) {
  const [left,right]=side, [top,bottom]=row, height=bottom-top;
  if(height<.038)return [];
  const yMid=(top+bottom)/2, lane:[number,number]=[top+height*.16,bottom-height*.11];
  const tilts=[-.023,0,.023];
  const strips=tilts.flatMap(tilt=>{
    const aligned=(x:number,y:number)=>sample(x+(y-yMid)*tilt,y);
    const peaks=edgeScan(aligned,0,left+.038,right-.038,lane,undefined,.0026,.43);
    return reversedEdges(peaks,.005,.044).filter(strip=>strip.confidence>=5.3).map(strip=>({...strip,tilt}));
  });
  const checked:Strip[]=strips.flatMap(strip=>{
    const x=middle(strip), stock=rails.flatMap(rail=>{
      const color=chroma(x,middle(rail));
      return color?[color]:[];
    });
    const locations=Array.from({length:14},(_,i)=>top+height*(.15+.72*i/13));
    const values = locations.flatMap(y=>{
      const dx=(y-yMid)*strip.tilt, half=(strip.high-strip.low)*.26;
      const pixels=[x-half,x,x+half].map(u=>sample(u+dx,y));
      return pixels.every((v):v is number=>v!==undefined)?[Math.max(...pixels)-Math.min(...pixels)]:[];
    });
    if(!values.length)return [];
    const roughness=median(values);
    if(roughness>17)return [];
    const colors=locations.map(y=>chroma(x+(y-yMid)*strip.tilt,y)).filter((color):color is Point=>!!color);
    const distances=colors.map(color=>Math.min(...stock.map(board=>Math.hypot(color[0]-board[0],color[1]-board[1]))));
    const agreement=stock.length?distances.filter(d=>d<.064).length/Math.max(1,distances.length):1;
    const confidence=strip.confidence*(.58+.42*agreement)-.37*roughness-160*(strip.high-strip.low);
    const unmistakableRim=strip.confidence>=25&&roughness<13&&strip.high-strip.low<.02;
    return (agreement>=.65||unmistakableRim&&agreement>=.43)&&confidence>=4.6?
      [{low:strip.low,high:strip.high,confidence}]:[];
  });
  // An object inside the slot can have a straight bright spine. The nose of the
  // upright rises all the way to the underside of the shelf above, with a matching finish.
  // Read this short zone separately so an object hiding one rim cannot shift the whole board.
  const junction:[number,number]=[top+height*.035,top+height*.145];
  const caps=reversedEdges(edgeScan(sample,0,left+.038,right-.038,junction,undefined,.0026,.47),.006,.033)
    .filter(strip=>strip.confidence>=10).flatMap(strip=>{
      const x=middle(strip), upper=sample(x,above), stock=chroma(x,above);
      const face=Array.from({length:7},(_,i)=>{
        const y=junction[0]+(junction[1]-junction[0])*(i+.5)/7;
        const value=sample(x,y), color=chroma(x,y);
        if(value===undefined||upper===undefined)return false;
        return Math.abs(value-upper)<=Math.max(17,upper*.26)&&
          (!stock||color&&Math.hypot(color[0]-stock[0],color[1]-stock[1])<.037);
      });
      if(face.filter(Boolean).length<5)return [];
      const core=checked.filter(item=>{
        const overlap=Math.min(item.high,strip.high)-Math.max(item.low,strip.low);
        return overlap>=.002||overlap>=-.0026&&item.high-item.low<strip.high-strip.low;
      }).sort((a,b)=>Math.abs(middle(a)-x)-Math.abs(middle(b)-x))[0];
      if(!core||Math.abs(middle(core)-x)>.016)return [];
      const inset=core.high-core.low<(strip.high-strip.low)*.80;
      const board=inset?{...strip,confidence:Math.min(strip.confidence,core.confidence)}:core;
      return [{...board,joint:Math.min(12,strip.confidence*.58)}];
    });
  const best:Strip[]=[];
  for(const strip of [...checked,...caps].sort((a,b)=>frontScore(b)-frontScore(a))){
    if(!best.some(other=>Math.abs(middle(strip)-middle(other))<.005))best.push(strip);
  }
  return best.sort((a,b)=>a.low-b.low);
}

function alignedDividerRims(sample:ReturnType<typeof sampler>,row:[number,number],slab:Strip) {
  const [top,bottom]=row, height=bottom-top, center=middle(slab);
  const scan=edgeScan(sample,0,center-.027,center+.027,[top+height*.22,bottom-height*.17],undefined,.003,.38);
  return reversedEdges(scan,.005,.027).some(rim=>Math.abs(middle(rim)-center)<.015&&rim.confidence>=5);
}

function unclaimedRails(sample:ReturnType<typeof sampler>,side:[number,number],bounds:[number,number],bands:readonly Strip[]) {
  const [l,r]=side, width=r-l, [top,bottom]=bounds;
  const lane=(start:number,end:number):[number,number]=>[l+width*start,l+width*end];
  const stripes=(start:number,end:number)=>reversedEdges(edgeScan(sample,1,top+.022,bottom-.022,lane(start,end),undefined,.003,.62),.006,.086)
    .filter(strip=>strip.confidence>=11);
  const right=stripes(.67,.94);
  // A rear surface or a broad reflection can pair with the nose of an already measured board.
  return stripes(.06,.33).some(strip=>bands.every(band=>strip.low>band.high+.012||strip.high<band.low-.012)&&
    right.some(other=>Math.abs(other.low-strip.low)<.009&&Math.abs(other.high-strip.high)<.009));
}

function reachesLowerRail(sample:ReturnType<typeof sampler>,row:[number,number],strip:Strip) {
  const [top,bottom]=row, height=bottom-top, x=middle(strip);
  const peaks=edgeScan(sample,0,x-.025,x+.025,[bottom-height*.16,bottom-height*.054],undefined,.0026,.55);
  return reversedEdges(peaks,.005,.033).some(other=>other.confidence>=8&&Math.abs(middle(other)-x)<.009);
}

function supportedDividers(grid:OpenShelving, candidates:readonly Strip[][], side:[number,number],
  hasDividingRims:(row:number,strip:Strip)=>boolean, measuredOnly:boolean) {
  const selections:(Strip[]|undefined)[]=grid.rows.map(()=>undefined);
  const [left,right]=side, span=right-left;
  function match(strips:readonly Strip[],stops:readonly number[],radius:number,positionWeight=15){
    const picks=stops.map(x=>strips.filter(strip=>Math.abs(middle(strip)-x)<radius)
      .sort((a,b)=>{
        const score=(strip:Strip)=>frontScore(strip)-positionWeight*Math.abs(middle(strip)-x)/radius;
        return score(b)-score(a);
      })[0]);
    return picks.every((strip):strip is Strip=>!!strip)&&new Set(picks).size===picks.length?picks:undefined;
  }
  const sameStripe=(a:Strip,b:Strip)=>Math.abs(middle(a)-middle(b))<.014&&
    Math.min(a.high,b.high)-Math.max(a.low,b.low)>.001;
  for(const [i,row] of grid.rows.entries()){
    if(!row.dividers.length)continue;
    const fromModel=measuredOnly?undefined:match(candidates[i],row.dividers.map(x=>left+x*span),span*.047);
    const fronts=strongestDisjoint(candidates[i].filter(strip=>strip.confidence>=12&&(strip.joint??0)>=7),.018,frontScore);
    selections[i]=fronts.length===row.dividers.length?fronts:fromModel;
  }
  for(let i=0;i<grid.rows.length-1;i++){
    const one=grid.rows[i].dividers.length, two=grid.rows[i+1].dividers.length;
    if(!one||!two||Math.max(one,two)>=12||Math.abs(one-two)>1)continue;
    // Recovery requires the same upright to be visible independently above and below a shared shelf.
    // A book edge in one row is insufficient to change the number of compartments.
    const paired=candidates[i].flatMap(a=>candidates[i+1].filter(b=>sameStripe(a,b)&&
      Math.min(a.high-a.low,b.high-b.low)<.026)
      .map(b=>{
        const aW=a.high-a.low,bW=b.high-b.low, visibleWidth=Math.max(aW,bW)<.027;
        const center=(middle(a)+middle(b))/2, width=visibleWidth?(aW+bW)/2:Math.min(aW,bW);
        return {low:center-width/2,high:center+width/2,joint:Math.min(a.joint??0,b.joint??0),confidence:Math.min(a.confidence,b.confidence)+
          (width>=.01&&width<=.022?4:0)};
      }));
    const contradicts=(strips:readonly Strip[])=>[i,i+1].some(row=>(selections[row]??[]).some(strip=>
      strip.confidence>=6.6&&(strip.joint??0)>=7&&strips.every(selected=>Math.abs(middle(selected)-middle(strip))>.031)));
    const observedStock=paired.filter(strip=>(strip.joint??0)>=6).map(strip=>strip.high-strip.low);
    const minimumStock=observedStock.length?Math.max(.006,median(observedStock)*.58):.008;
    const physical=(strip:Strip)=> (strip.joint??0)>=6||strip.high-strip.low>=minimumStock;
    const twinRims=paired.filter(strip=>strip.confidence>=6.6&&physical(strip));
    const joined=strongestDisjoint(twinRims,.020,frontScore);
    // Where reflection hides a leading face in one row, require the two rims
    // at that same position in the other row. No nominal bay spacing is used.
    const aligned=[i,i+1].flatMap(reference=>candidates[reference].filter(strip=>
      strip.confidence>=((strip.joint??0)>=6?7:12)&&physical(strip)&&strip.high-strip.low<.027&&
      (candidates[reference===i?i+1:i].some(other=>sameStripe(other,strip))||hasDividingRims(reference===i?i+1:i,strip))));
    const additional=strongestDisjoint(aligned,.020,frontScore).filter(strip=>
      joined.every(other=>Math.abs(middle(strip)-middle(other))>.020)).sort((a,b)=>frontScore(b)-frontScore(a));
    for(const count of [...new Set([one,two])].sort((a,b)=>b-a)){
      const missing=count-joined.length;
      const confirmed=missing>0&&joined.length>=Math.ceil(count/3)&&additional.length>=missing&&
        (additional.length===missing||frontScore(additional[missing-1])>=1.2*frontScore(additional[missing]));
      const shared=missing===0?joined:confirmed?[...joined,...additional.slice(0,missing)].sort((a,b)=>a.low-b.low):undefined;
      if(!shared||contradicts(shared))continue;
      const registered=shared.map(strip=>{
        const center=middle(strip), alternatives=twinRims.filter(other=>Math.abs(middle(other)-center)<.0085&&
          other.confidence>=strip.confidence*.81);
        if(!alternatives.length)return {...strip,paired:true as const};
        const distinct=new Map(alternatives.map(other=>[Math.round(middle(other)*1000),other]));
        const shift=median([...distinct.values()].map(middle))-center;
        return {...strip,low:strip.low+shift,high:strip.high+shift,paired:true as const};
      });
      selections[i]=registered;
      selections[i+1]=registered;
      break;
    }
  }
  return selections;
}

type ShelfPhotoOptions = {requireComplete?:boolean; recoverDividerCounts?:boolean};

async function measureShelfPlane(image:Buffer,guide:PhotoQuad,grid:OpenShelving,projectedEnds:boolean,options:ShelfPhotoOptions) {
  const measuredOnly=options.requireComplete===true;
  const frame=await photographedFrame(image,guide,grid.rows.length,projectedEnds);
  if(!frame)return;
  const {photo,quad,rails}=frame, toImage=sourceProjection(photo.quad), toPlane=rectifyPhotoQuad(quad);
  if(!toPlane)return;
  const sample=sampler(photo,quad), chroma=frontChroma(photo,quad);
  const at=(y:number)=>toPlane(toImage(.5,y))?.[1]??NaN;
  const top=at(rails.topInside), floor=at(rails.bottomInside);
  const bands=rails.inner.map(band=>({...band,low:at(band.low),high:at(band.high)}));
  if(!(top>=.007 && top<.18 && floor>.7 && floor<.994 &&
      bands.every(band=>band.low>top&&band.high<floor&&band.high-band.low>=.004)))return;

  const rows=grid.rows.map((_,i):[number,number]=>[bands[i-1]?.high??top,bands[i]?.low??floor]);
  const upper=rows[0], height=upper[1]-upper[0];
  const left=bestEdge(edgeScan(sample,0,.004,.17,[upper[0]+height*.14,upper[1]-height*.13],undefined,.003,.54),.01,.145);
  const right=bestEdge(edgeScan(sample,0,.83,.996,[upper[0]+height*.14,upper[1]-height*.13],undefined,.003,.54),.855,.99);
  const measuredSides=left?.polarity===-1 && right?.polarity===1 && right.at-left.at>.71 &&
    Math.abs(left.at-(1-right.at))<.031;
  const sideFraction=measuredSides?(left.at+1-right.at)/2:grid.sideFraction;
  const side:[number,number]=[sideFraction,1-sideFraction];
  const scans=rows.map((row,i)=>dividerStrips(sample,chroma,bands,side,row,i?middle(bands[i-1]):top/2));
  const hasRims=(row:number,strip:Strip)=>alignedDividerRims(sample,rows[row],strip);
  const hasFoot=(row:number,strip:Strip)=>reachesLowerRail(sample,rows[row],strip);
  const select=(hint:OpenShelving)=>supportedDividers(hint,scans,side,hasRims,measuredOnly);
  let selections=select(grid);
  const front=quad.map(([x,y]):Point=>[x/photo.width*1000,y/photo.height*1000]) as PhotoQuad;
  const fullFront=measuredOnly&&measuredSides&&front.every(point=>point.every(value=>value>=5&&value<=995))&&
    !unclaimedRails(sample,side,[top,floor],bands);
  const supported=(hint:OpenShelving,chosen:ReturnType<typeof select>)=>fullFront&&hint.rows.every((row,i)=>{
    const selected=chosen[i]??[];
    return selected.length>=row.dividers.length&&selected.every(strip=>strip.paired||strip.confidence>=8&&(strip.joint??0)>=6)&&
      !scans[i].some(strip=>strip.confidence>=12&&(strip.joint??0)>=7&&
        selected.every(item=>Math.abs(middle(strip)-middle(item))>.024)&&hasFoot(i,strip));
  });
  let complete=supported(grid,selections), recoveredCounts=false;
  if(!complete&&fullFront&&options.recoverDividerCounts){
    // A candidate count comes from full strips that meet both shelves in that row.
    // Other rows can share a strip only where their own rims and lower joint remain visible.
    const mounted=scans.map((items,i)=>strongestDisjoint(items.filter(strip=>
      strip.confidence>=12&&(strip.joint??0)>=7&&hasFoot(i,strip)),.018,frontScore));
    const hint={...grid,rows:grid.rows.map((row,i)=>mounted[i].length>row.dividers.length?
      {...row,dividers:mounted[i].map(strip=>(middle(strip)-side[0])/(side[1]-side[0]))}:row)};
    if(hint.rows.some((row,i)=>row!==grid.rows[i])){
      const candidate=select(hint);
      const contains=(items:readonly Strip[]|undefined,strip:Strip)=>items?.some(item=>Math.abs(middle(item)-middle(strip))<.018);
      const measuredCount=candidate.every((items,i)=>{
        const chosen=items??[], original=grid.rows[i].dividers.length;
        return chosen.length>=original&&mounted[i].every(strip=>contains(chosen,strip))&&
          (chosen.length===original||chosen.every(strip=>hasFoot(i,strip)&&(contains(mounted[i],strip)||
            strip.paired&&hasRims(i,strip)&&(contains(mounted[i-1],strip)||contains(mounted[i+1],strip)))));
      });
      if(measuredCount&&supported(hint,candidate)){
        selections=candidate;
        complete=true;
        recoveredCounts=true;
      }
    }
  }
  const dividers=selections.flatMap(items=>items??[]);
  // A reflection can show only the rim of a divider. Use the best-resolved
  // edges for the common stock thickness, rather than sizing all of it to that rim.
  const strongest=Math.max(0,...dividers.map(strip=>strip.confidence));
  const stock=dividers.filter(strip=>strip.confidence>=strongest*.83);
  const lowerStock=1-floor, totalBase=lowerStock-top;
  const updated=openShelvingSchema.safeParse({
    ...grid,
    sideFraction,endFraction:top,shelfFraction:median(bands.map(band=>band.high-band.low)),
    ...(stock.length>0&&{verticalFraction:median(stock.map(strip=>strip.high-strip.low))}),
    ...(totalBase>=.032?{baseFraction:totalBase}:{baseFraction:0,bottomFraction:lowerStock}),
    rows:grid.rows.map((row,i)=>({
      bottom:i===rows.length-1?1:(middle(bands[i])-top)/(floor-top),
      dividers:selections[i]?.map(strip=>(middle(strip)-side[0])/(side[1]-side[0]))??row.dividers,
    })),
  });
  if(!updated.success)return;
  return {grid:updated.data,quad:front,
    evidence:{measuredSides,dividerRows:selections.filter(value=>value?.length).length,dividers:dividers.length,
      supportedJoints:dividers.filter(strip=>(strip.joint??0)>=6).length,complete,recoveredCounts}};
}

/** Verify structural leading edges inside the located front plane before replacing the corresponding visual estimates. */
export async function refineOpenShelfPhoto(image:Buffer,guide:PhotoQuad,grid:OpenShelving,options:ShelfPhotoOptions={}) {
  const measuredOnly=options.requireComplete===true;
  if(measuredOnly&&guide.some(point=>point.some(value=>value<5||value>995)))return;
  const differentCounts=(a:OpenShelving,b:OpenShelving)=>a.rows.some((row,i)=>row.dividers.length!==b.rows[i]?.dividers.length);
  async function read(projectedEnds:boolean) {
    const first=await measureShelfPlane(image,guide,grid,projectedEnds,options);
    if(!first)return;
    // The guide only locates the item. Re-register the internal edges in the
    // photographed frame so a short or leaning guide cannot move a divider.
    const cornerShift=Math.max(...first.quad.flatMap(([x,y],i)=>[Math.abs(x-guide[i][0]),Math.abs(y-guide[i][1])]));
    if(first.evidence.measuredSides||cornerShift>=90){
      const registered=await measureShelfPlane(image,first.quad,grid,projectedEnds,options);
      if(registered?.evidence.complete&&first.evidence.complete&&(first.evidence.recoveredCounts||registered.evidence.recoveredCounts)&&
        differentCounts(first.grid,registered.grid))return 'conflict' as const;
      if(measuredOnly&&first.evidence.complete!==registered?.evidence.complete)return registered?.evidence.complete?registered:first;
      if(registered&&(!first.evidence.measuredSides||registered.evidence.measuredSides)&&
        registered.evidence.dividerRows>=first.evidence.dividerRows&&registered.evidence.dividers>=first.evidence.dividers&&
        registered.evidence.supportedJoints>=first.evidence.supportedJoints)return registered;
    }
    return first;
  }
  const primary=await read(false);
  if(primary==='conflict')return;
  if(measuredOnly){
    if(primary?.evidence.complete&&!primary.evidence.recoveredCounts)return primary;
    const alternative=await read(true);
    if(alternative==='conflict')return;
    if(primary?.evidence.complete)return alternative?.evidence.complete&&differentCounts(primary.grid,alternative.grid)?undefined:primary;
    return alternative?.evidence.complete?alternative:undefined;
  }
  const expectedRows=grid.rows.filter(row=>row.dividers.length).length;
  if(primary?.evidence.measuredSides&&primary.evidence.dividerRows>=expectedRows)return primary;
  const alternative=await read(true);
  if(alternative==='conflict')return;
  if(!primary)return alternative;
  if(alternative?.evidence.measuredSides&&(
    !primary.evidence.measuredSides || alternative.evidence.dividerRows>primary.evidence.dividerRows))return alternative;
  return primary;
}
