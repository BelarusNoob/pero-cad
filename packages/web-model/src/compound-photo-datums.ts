import sharp from 'sharp';
import { compoundPhotoQuad, type CompoundPhotoNode, type CompoundPhotoPerception, type CompoundPhotoPoint } from './compound-photo-perception.js';
import type { FastImageSize } from './fast-perception.js';

type Point = CompoundPhotoPoint;
type View = { data: Buffer; width: number; height: number; scale: Point };
type Stroke = { at: (x: number) => number; slope: number; error: number };

export type WrittenPhotoDatums = { rims: ReadonlySet<string>; uprightSupports: ReadonlySet<string> };

function fit(points: Point[]): Stroke {
  const mx = points.reduce((sum,p) => sum+p[0],0) / points.length;
  const my = points.reduce((sum,p) => sum+p[1],0) / points.length;
  const slope = points.reduce((sum,p) => sum+(p[0]-mx)*(p[1]-my),0) / points.reduce((sum,p) => sum+(p[0]-mx)**2,0);
  const at = (x: number) => my + slope * (x - mx);
  return { at, slope, error: points.reduce((sum,p) => sum + (p[1]-at(p[0]))**2,0) };
}

function corner(points: Point[]) {
  let best: { left: Stroke; right: Stroke; error: number } | undefined;
  for (let i = Math.ceil(points.length * .075); i <= points.length * .925; i += 2) {
    const left = fit(points.slice(2,i)), right = fit(points.slice(i, -2));
    const error = left.error + right.error;
    if (Math.abs(left.slope - right.slope) >= .07 && (!best || error < best.error)) best = {left,right,error};
  }
  if (!best || best.error > points.length * 3.2) return;
  const x = (best.left.at(0) - best.right.at(0)) / (best.right.slope - best.left.slope);
  if (x <= points[0][0] || x >= points.at(-1)![0]) return;
  return { x, left: best.left, right: best.right };
}

function median(values: number[]) {
  return [...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
}

function robustStroke(points: Point[]) {
  let inliers=points;
  for (let pass=0;pass<3;pass++) {
    if (inliers.length<12) return;
    const line=fit(inliers), tolerance=Math.max(2,median(inliers.map(([x,y])=>Math.abs(y-line.at(x))))*3);
    inliers=inliers.filter(([x,y])=>Math.abs(y-line.at(x))<=tolerance);
  }
  if (inliers.length < points.length*.68) return;
  return fit(inliers);
}

/** Read a flat drawer bank between two louvered fields when the supplied front and its fields disagree. */
export async function readWoodenReturnFront(bytes: Buffer, size: FastImageSize, node: CompoundPhotoNode) {
  const face=node.planes.find(plane=>plane.face==='front'), fields=node.facades??[];
  const drawers=fields.filter(field=>field.kind==='drawer'), doors=fields.filter(field=>field.kind==='door');
  if(!face||node.finish.kind!=='wood'||drawers.length<2||doors.length!==2||fields.length!==drawers.length+doors.length) return;
  const {data,info}=await sharp(bytes,{limitInputPixels:40_000_000}).rotate().resize({width:1280,height:1280,fit:'inside',withoutEnlargement:true})
    .flatten({background:'white'}).toColourspace('srgb').removeAlpha().raw().toBuffer({resolveWithObject:true});
  const scale:Point=[info.width/size.width,info.height/size.height];
  const native=([x,y]:Point):Point=>[x/scale[0],y/scale[1]];
  const inset=(x:number,y:number)=>(Math.round(y)*info.width+Math.round(x))*3;
  const wood=(x:number,y:number)=>{
    const at=inset(x,y);
    return data[at]>=44&&data[at]-data[at+2]>=13&&data[at]-data[at+1]>=5;
  };
  const luma=(x:number,y:number)=>{
    const at=inset(x,y);
    return (data[at]+2*data[at+1]+data[at+2])/4;
  };
  const left=(face.quad[0][0]+face.quad[3][0])/2*scale[0], right=(face.quad[1][0]+face.quad[2][0])/2*scale[0];
  const span=right-left;
  if(span<info.width*.27)return;
  const low=Math.max(8,Math.round(Math.min(...face.quad.map(p=>p[1]*scale[1]))-span*.26));
  const high=Math.min(info.height-9,Math.round(Math.max(...face.quad.map(p=>p[1]*scale[1]))+span*.21));
  const top:Point[]=[],bottom:Point[]=[];
  for(let x=Math.ceil(left+span*.027);x<right-span*.026;x+=2){
    const known=[];
    for(let y=low;y<=high;y++) if(wood(x,y))known.push(y);
    const first=known[0], last=known.at(-1);
    if(first===undefined||last===undefined||last-first<span*.20||known.length < (last-first)*.43)continue;
    bottom.push([x,last]);
    if(x>=left+span*.32)top.push([x,first]);
  }
  if(top.length<span*.21||bottom.length<span*.32) return;
  const roof=robustStroke(top), base=robustStroke(bottom);
  if(!roof||!base || base.at(left)-roof.at(left)<span*.20 || base.at(right)-roof.at(right)<span*.22) return;
  const thickness=(x:number)=>base.at(x)-roof.at(x);
  const colorFraction=(x:number)=>{
    const a=Math.ceil(roof.at(x)+thickness(x)*.19),b=Math.floor(base.at(x)-thickness(x)*.09);
    let matches=0;
    for(let y=a;y<=b;y++)if(wood(x,y))matches++;
    return matches/(b-a+1);
  };
  const slots:number[][]=[];
  let active:number[]=[];
  for(let x=Math.ceil(left+span*.10);x<right-span*.09;x++){
    if(colorFraction(x)>=.90) active.push(x);
    else if(active.length){slots.push(active);active=[];}
  }
  if(active.length)slots.push(active);
  const deskDrawerX=median(drawers.flatMap(field=>field.quad.map(p=>p[0]*scale[0])));
  const slot=slots.filter(run=>run.length>=span*.24&&run.length<=span*.67&&
      run[0]>left+span*.11&&run.at(-1)!<right-span*.105)
    .sort((a,b)=>Math.abs(median(a)-deskDrawerX)-Math.abs(median(b)-deskDrawerX))[0];
  if(!slot)return;
  const [drawerLeft,drawerRight]=[slot[0]-.5,slot.at(-1)!+.5];
  const opaqueSides=[[left,drawerLeft],[drawerRight,right]];
  if(opaqueSides.some(([a,b])=>median(Array.from({length:13},(_,i)=>colorFraction(Math.round(a+(b-a)*(.24+i*.48/12)))))>.84))return;
  const lines:{level:number;score:number}[]=[];
  for(let y=28;y<=337;y++){
    const level=y/385;
    const strength=Array.from({length:31},(_,i)=>{
      const x=drawerLeft+(drawerRight-drawerLeft)*(.08+i*.83/30), v=roof.at(x)+thickness(x)*level;
      return (luma(x,v-4)+luma(x,v+4))/2-Math.min(luma(x,v-1),luma(x,v),luma(x,v+1));
    });
    const coverage=strength.filter(value=>value>=4.5).length/strength.length, score=median(strength);
    if (coverage>=.66 && score>=6)lines.push({level,score:score*coverage});
  }
  const dividers:number[]=[];
  for(const line of lines.sort((a,b)=>b.score-a.score)) {
    if(dividers.every(level=>Math.abs(level-line.level)>.52/drawers.length))dividers.push(line.level);
    if(dividers.length===drawers.length-1)break;
  }
  if(dividers.length!==drawers.length-1)return;
  const levels=[0,...dividers.sort((a,b)=>a-b),1];
  const polygon=(x0:number,x1:number,t0:number,t1:number)=>{
    const at=(x:number,t:number)=>native([x,roof.at(x)+thickness(x)*t]);
    return [at(x0,t0),at(x1,t0),at(x1,t1),at(x0,t1)] as [Point,Point,Point,Point];
  };
  const order=(field:typeof fields[number],axis:0|1)=>median(field.quad.map(p=>p[axis]));
  const orderedDoors=[...doors].sort((a,b)=>order(a,0)-order(b,0)),orderedDrawers=[...drawers].sort((a,b)=>order(a,1)-order(b,1));
  return {...node,planes:node.planes.map(plane=>plane===face?{...plane,quad:polygon(left,right,0,1)}:plane),facades:[
    {...orderedDoors[0],quad:polygon(left,drawerLeft,0,1)},
    ...orderedDrawers.map((field,i)=>({...field,quad:polygon(drawerLeft,drawerRight,levels[i],levels[i+1])})),
    {...orderedDoors[1],quad:polygon(drawerRight,right,0,1)},
  ]};
}

function readWoodRim(raster: View, node: CompoundPhotoNode) {
  const plane = node.planes.find(plane => plane.face === 'top');
  if (!plane) return;
  const bounds = plane.quad.map(([x,y]) => [x * raster.scale[0], y * raster.scale[1]]);
  const [left,right,top,bottom] = [Math.min(...bounds.map(p=>p[0])),Math.max(...bounds.map(p=>p[0])),
    Math.min(...bounds.map(p=>p[1])),Math.max(...bounds.map(p=>p[1]))];
  const width = right - left, guard = width * .055;
  if (width < raster.width * .43) return;
  const roof: Point[] = [], sole: Point[] = [];
  const y0 = Math.max(2,Math.round(top - width * .17)), y1 = Math.min(raster.height - 3, Math.round(bottom + width * .10));
  const wood = (x: number,y: number) => {
    if (y < 0 || y >= raster.height) return false;
    const i = (y * raster.width + x) * 3, data = raster.data;
    return data[i] - data[i+2] >= 16 && data[i+1] - data[i+2] >= 7;
  };
  for (let x = Math.max(2,Math.round(left - guard)); x <= Math.min(raster.width - 3,right + guard); x += 2) {
    const sky = (y0 * raster.width + x) * 3;
    const neutral = Math.max(...raster.data.subarray(sky, sky+3)) - Math.min(...raster.data.subarray(sky, sky+3)) < 10;
    if (!neutral || raster.data[sky+1] < 208) continue;
    let a = y0 + 2;
    while (a < y1 && !(wood(x,a) && wood(x,a+1) && wood(x,a+2))) a++;
    if (a >= y1) continue;
    let b = a+3;
    while (b < y1 && (wood(x,b) || wood(x,b+1) || wood(x,b+2))) b++;
    if (b < y1 && b - a >= 7) { roof.push([x,a]); sole.push([x,b-.5]); }
  }
  if (roof.length < width * .40 || roof.at(-1)![0] - roof[0][0] < width * .85 ||
    roof.slice(1).some((p,i)=>p[0]-roof[i][0] > 12)) return;
  const upper = corner(roof), lower = corner(sole);
  if (!upper || !lower || Math.abs(upper.x - lower.x) < width * .37) return;
  const x0 = roof[0][0], x1 = roof.at(-1)![0];
  const t0 = lower.left.at(x0) - upper.left.at(x0), t1 = lower.right.at(x1) - upper.right.at(x1);
  if (Math.min(t0,t1) < 6 || Math.max(t0,t1) > width * .075 || Math.abs(t0 - t1) >= Math.max(t0,t1) * .37) return;
  const thicknessAt = t0 + (t1 - t0) * (lower.x - x0) / (x1 - x0);
  const l: Point = [x0,upper.left.at(x0)], r: Point = [x1,upper.right.at(x1)];
  const near: Point = [lower.x, lower.left.at(lower.x) - thicknessAt], far: Point = [upper.x,upper.left.at(upper.x)];
  const q: [Point,Point,Point,Point] = lower.x > upper.x ? [l,near,r,far] : [near,r,far,l];
  if (!compoundPhotoQuad(q)) return;
  const native = ([x,y]: Point): Point => [x/raster.scale[0],y/raster.scale[1]];
  const strip: [Point,Point,Point,Point] = lower.x > upper.x ? [l,near,[near[0],lower.left.at(near[0])],[l[0],lower.left.at(l[0])]] :
    [near,r,[r[0],lower.right.at(r[0])],[near[0],lower.right.at(near[0])]];
  return { top: q.map(native) as typeof q, front: strip.map(native) as typeof strip };
}

function uprightShaft(luma: (x: number,y: number) => number, center: number, base: number, span: number, height: number) {
  const left=Math.round(center-span*1.2), right=Math.round(center+span*1.2);
  const profile: Point[]=[];
  for(let i=0;i<27;i++) {
    const y=Math.round(base-height*(.16+i*.51/26));
    const outside=[luma(left-5,y),luma(left-2,y),luma(right+2,y),luma(right+5,y)].sort((a,b)=>a-b);
    if(outside[1]<237 || outside[3]-outside[0]>12)continue;
    const stock=Array.from({length:right-left+1},(_,i)=>left+i).filter(x=>luma(x,y)<outside[1]-7);
    if(stock.length<span*.53 || stock.at(-1)!-stock[0]>span*1.85)continue;
    const x=(stock[0]+stock.at(-1)!)/2;
    if(Math.abs(x-center)<span*.33)profile.push([y,x]);
  }
  if(profile.length<18 || profile[0][0]-profile.at(-1)![0]<height*.32)return false;
  const line=fit(profile);
  return Math.abs(line.slope)<.012 && line.error/profile.length<Math.max(1,span*.038)**2;
}

/** Register a light-wood rim and any visible straight shafts of the authored supports. */
export async function refineWrittenWoodPanel(observation: CompoundPhotoPerception, bytes: Buffer, size: FastImageSize,
  authored: ReadonlySet<string>, authoredSupports: ReadonlySet<string> = new Set()): Promise<WrittenPhotoDatums | undefined> {
  const candidates = observation.assembly.nodes.filter(node => node.kind === 'worktop' && node.finish.kind === 'wood' && authored.has(node.id) &&
    node.planes.some(plane => plane.face === 'top'));
  const legs = observation.assembly.nodes.filter(node => node.kind === 'support' && node.cylinder && authoredSupports.has(node.id));
  if (!candidates.length && !legs.length) return;
  const {data,info} = await sharp(bytes,{limitInputPixels:40_000_000}).rotate().resize({width:1280,height:1280,fit:'inside',withoutEnlargement:true})
    .flatten({background:'white'}).toColourspace('srgb').removeAlpha().raw().toBuffer({resolveWithObject:true});
  const raster: View = {data,width:info.width,height:info.height,scale:[info.width/size.width,info.height/size.height]};
  const rims=new Set<string>(), uprightSupports=new Set<string>();
  for (const node of candidates) {
    const read = readWoodRim(raster,node);
    if (!read) continue;
    node.planes = [{ face:'top',quad:read.top },{ face:'front',quad:read.front }];
    rims.add(node.id);
  }
  for (const leg of legs) {
    const shape = leg.cylinder!, width = shape.bottomDiameter ?? shape.topDiameter;
    if (!width) continue;
    const [x,y] = shape.bottom.map((v,i) => v*raster.scale[i]);
    const span = Math.hypot((width[0][0]-width[1][0])*raster.scale[0],(width[0][1]-width[1][1])*raster.scale[1]);
    const height = Math.abs(shape.bottom[1]-shape.top[1])*raster.scale[1];
    if (span < 5 || height < 30) continue;
    const luma = (x:number,y:number) => {
      if (x<0 || x>=raster.width || y<0 || y>=raster.height) return 255;
      const i = (y*raster.width+x)*3;
      return (raster.data[i]+2*raster.data[i+1]+raster.data[i+2])/4;
    };
    const near = Math.max(1,Math.round(x-span*1.8)), far = Math.min(raster.width-2,Math.round(x+span*1.8));
    const from = Math.round(y-height*.14), to = Math.round(y+height*.16);
    const marks: { center: number; y: number; width: number }[] = [];
    for (let row=from; row<=to; row++) {
      let start: number | undefined;
      for (let col=near; col<=far; col++) {
        if (luma(col,row) < 137) { start ??= col; continue; }
        if (start === undefined) continue;
        const detected = col-start;
        if (detected >= span*.40 && detected <= span*1.85 && luma(start-3,row)>182 && luma(col+3,row)>182)
          marks.push({center:(start+col-1)/2,y:row,width:detected});
        start = undefined;
      }
    }
    const end = marks.at(-1);
    if (!end) continue;
    const controls = marks.filter(mark => Math.abs(mark.center-end.center) <= span*.20 && end.y-mark.y <= Math.max(5,span*.38));
    if (new Set(controls.map(mark=>mark.y)).size < 3 || luma(Math.round(end.center),end.y+3) < 188) continue;
    const ground = (end.y - Math.max(1.5,span*.067))/raster.scale[1], center = controls.sort((a,b)=>a.center-b.center)[Math.floor(controls.length/2)].center;
    shape.bottom = [center/raster.scale[0],ground];
    shape.bottomDiameter = [[(center-end.width/2)/raster.scale[0],ground],[(center+end.width/2)/raster.scale[0],ground]];
    if (uprightShaft(luma,center,end.y,span,height)) {
      uprightSupports.add(leg.id);
      const witness=observation.assembly.relations.find(link=>link.kind==='ground'&&link.nodeId===leg.id);
      if(witness?.kind==='ground') witness.points=[shape.bottom];
    }
  }
  return {rims,uprightSupports};
}

export type VisibleMetalEnd = { aperture: { center: Point; width: number; height: number }; stockFraction: number; riseFraction: number;
  topQuad?: [Point, Point, Point, Point] };

/** An open end frame yields a large bright component fully enclosed by its visible metal stock. */
export async function readVisibleMetalEnd(bytes: Buffer, size: FastImageSize, slab: CompoundPhotoNode): Promise<VisibleMetalEnd | undefined> {
  const top = slab.planes.find(plane => plane.face === 'top');
  if (!top) return;
  const {data,info} = await sharp(bytes,{limitInputPixels:40_000_000}).rotate().resize({width:1152,height:1152,fit:'inside',withoutEnlargement:true})
    .flatten({background:'white'}).greyscale().raw().toBuffer({resolveWithObject:true});
  const {width,height} = info, scale: Point = [width/size.width,height/size.height];
  const native = ([x,y]:Point):Point => [x/scale[0],y/scale[1]];
  const at = (x:number,y:number) => x>=0&&x<width&&y>=0&&y<height ? data[Math.round(y)*width+Math.round(x)] : 255;
  if ([at(5,5),at(width-6,5),at(5,height-6),at(width-6,height-6)].some(value=>value<218)) return;
  const xs = top.quad.map(p=>p[0]*scale[0]), min = Math.min(...xs), max = Math.max(...xs), plate = max-min;
  const visited = new Uint8Array(data.length), queue = new Int32Array(data.length);
  let best: { a:number; b:number; c:number; d:number; count:number; id:number } | undefined;
  const components = new Int32Array(data.length);
  for (let seed=0; seed<data.length; seed++) {
    if (visited[seed] || data[seed]<224) continue;
    const id = seed+1;
    let a=width,c=0,b=height,d=0,count=1;
    queue[0]=seed;visited[seed]=1;
    for (let i=0;i<count;i++) {
      const p=queue[i],x=p%width,y=Math.floor(p/width);
      components[p]=id;
      a=Math.min(a,x);c=Math.max(c,x);b=Math.min(b,y);d=Math.max(d,y);
      for (const next of [x>0?p-1:-1,x<width-1?p+1:-1,y>0?p-width:-1,y<height-1?p+width:-1]) {
        if (next>=0 && !visited[next] && data[next]>=224) {visited[next]=1;queue[count++]=next;}
      }
    }
    const center=(a+c)/2, position=(center-min)/plate;
    if (a<=2||b<=2||c>=width-3||d>=height-3||c-a<plate*.14||c-a>plate*.49||d-b<height*.13||d-b>height*.50||
      position<-.03||position>1.03||position>.46&&position<.54||count < (c-a)*(d-b)*.53) continue;
    if (!best || count>best.count) best={a,b,c,d,count,id};
  }
  if (!best) return;
  const {a,b,c,d,id} = best, rows: {left:number;right:number;stock:number}[] = [];
  for(let i=0;i<19;i++){
    const y=Math.round(b+(d-b)*(.31+i*.43/18));
    const line = Array.from({length:c-a+1},(_,j)=>a+j).filter(x=>components[y*width+x]===id);
    if (line.length<(c-a)*.74) continue;
    const left=line[0],right=line.at(-1)!;
    let p=left-1,q=right+1;
    while(p>1&&left-p<45&&at(p,y)<224)p--;
    while(q<width-2&&q-right<45&&at(q,y)<224)q++;
    if(left-p<4||q-right<4||at(p-1,y)<209||at(q+1,y)<209)continue;
    rows.push({left,right,stock:(left-p+q-right)/2});
  }
  if(rows.length<12)return;
  const center:Point=[(a+c)/2,(b+d)/2];
  const middle = (values:number[]) => [...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
  const stock=middle(rows.map(row=>row.stock)), clear=middle(rows.map(row=>row.right-row.left));
  const aperture = {center:native(center),width:(clear+stock*2)/scale[0],height:(d-b)/scale[1]};
  const stockFraction=stock/(clear+stock*2);
  if(stockFraction<.024||stockFraction>.19)return;
  const base = Array.from({length:17},(_,i)=>Math.round(a+(c-a)*(.20+i*.60/16))).flatMap(x=>{
    let y=d;
    while(y>=b && components[y*width+x]!==id)y--;
    if(y<b)return [];
    let exit=y+1;
    while(exit<height-2&&exit-y<40&&at(x,exit)<189)exit++;
    return exit-y>=4&&at(x,exit+2)>198?[exit-y]:[];
  });
  if(base.length<9)return;
  const riseFraction=middle(base)/(d-b+middle(base)*2);
  if(riseFraction<.021||riseFraction>.13)return;
  const result: VisibleMetalEnd={aperture,stockFraction,riseFraction};
  if (center[0] > (min+max)/2) return result;
  const topMin=Math.min(...top.quad.map(p=>p[1]*scale[1]));
  const y0=Math.max(4,Math.round(topMin-plate*.26)), y1=Math.min(height-3,Math.round(b+stock*1.8));
  const runs: Point[][]=[];
  let run:Point[]=[];
  const scanLeft=Math.max(3,Math.floor(min-plate*.12)), scanRight=Math.min(width-4,Math.ceil(max+plate*.43));
  for(let x=scanLeft;x<=scanRight;x+=2){
    let y=y0;
    while(y<y1&&!(at(x,y)<164&&at(x,y+1)<164))y++;
    if(y>=y1)continue;
    const prior=run.at(-1);
    if(prior&&(x-prior[0]>7||Math.abs(y-prior[1])>10)){runs.push(run);run=[];}
    run.push([x,y]);
  }
  runs.push(run);
  const roof=runs.sort((p,q)=>q.length-p.length)[0];
  if(roof.length<plate*.38 || roof[0][0]<=scanLeft+1 || roof.at(-1)![0]>=scanRight-2)return result;
  const roofCorner=corner(roof);
  if(!roofCorner)return result;
  const rim:Point[]=[];
  for(const [x,top] of roof){
    if(x<roof[0][0]+4||x>a-stock-3)continue;
    let y=top;
    while(y<top+24&&at(x,y)<184)y++;
    if(y<top+24)rim.push([x,y-.75]);
  }
  if(rim.length<14)return result;
  const short=fit(rim);
  if(short.error/rim.length>2.8||Math.abs(short.slope)>.48)return result;
  const tip=roof.at(-1)!, rightEdge=middle(rows.map(row=>row.right));
  let candidate:{x:number;y:number;quality:number}|undefined;
  for(let x=Math.round(rightEdge-stock*.37);x<=rightEdge+stock*2.4;x++){
    const y=short.at(x), span=tip[0]-x;
    if(span<plate*.40)continue;
    let votes=0,quality=0;
    for(let j=0;j<31;j++){
      const t=.10+j*.82/30, u=x+span*t, v=y+(tip[1]-y)*t;
      const read=Math.abs(at(u,v-3)-at(u,v+3));
      if(read>=11)votes++;
      quality+=Math.min(65,read);
    }
    if(votes>=17&&(!candidate||quality>candidate.quality))candidate={x,y,quality};
  }
  if(!candidate)return result;
  const points:[Point,Point,Point,Point]=[[candidate.x,candidate.y-1.1],tip,[roofCorner.x,roofCorner.left.at(roofCorner.x)],roof[0]];
  if(compoundPhotoQuad(points))result.topQuad=points.map(native) as typeof points;
  return result;
}
