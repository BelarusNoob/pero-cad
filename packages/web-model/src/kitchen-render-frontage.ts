import sharp from 'sharp';

export type RenderedKitchenField = {type:'drawer-stack'|'door';drawers?:number;relativeWidth:number};

type Raster = {data:Buffer;width:number;height:number;channels:number};
type Line = {slope:number;intercept:number;error:number};
type Cell = {left:number;right:number;top:Line;bottom:Line;area:number;height:number};
type Bay = {left:number;right:number;top:Line;bottom:Line;drawers:number;area:number};
type Reading = {fields:RenderedKitchenField[];bays:Bay[];roof:Line;height:number;score:number};
type RenderedIsland = {cooktopFraction:number;lengthInCooktops:number;completeTop:boolean};

const xMid=(cell:Pick<Cell,'left'|'right'>)=>(cell.left+cell.right)/2;
const span=(cell:Pick<Cell,'left'|'right'>)=>cell.right-cell.left;
const at=(line:Line,x:number)=>line.slope*x+line.intercept;
const centre=(values:number[])=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];

function line(points:readonly (readonly [number,number])[]):Line|undefined {
  if(points.length<5)return;
  const n=points.length,mx=points.reduce((sum,p)=>sum+p[0],0)/n,my=points.reduce((sum,p)=>sum+p[1],0)/n;
  const variance=points.reduce((sum,p)=>sum+(p[0]-mx)**2,0);
  if(!variance)return;
  const slope=points.reduce((sum,p)=>sum+(p[0]-mx)*(p[1]-my),0)/variance;
  const intercept=my-slope*mx;
  return {slope,intercept,error:centre(points.map(([x,y])=>Math.abs(y-slope*x-intercept)))};
}

function flatPatches(raster:Raster,shade:number,range:number):Cell[] {
  const {data,width:w,height:h,channels:c}=raster, count=w*h;
  const mask=new Uint8Array(count),queue=new Int32Array(count);
  const first=Math.floor(.31*h)*w;
  for(let i=first;i<count;i++){
    const r=data[i*c],g=data[i*c+1],b=data[i*c+2];
    const level=(r+g+b)/3;
    if(Math.abs(level-shade)<=range&&Math.max(r,g,b)-Math.min(r,g,b)<=21)mask[i]=1;
  }
  const result:Cell[]=[];
  const minArea=Math.max(100,Math.round(w*h*.00066));
  const upper=new Int32Array(w),lower=new Int32Array(w);
  for(let p=first;p<count;p++){
    if(!mask[p])continue;
    queue[0]=p;mask[p]=0;
    let n=1,left=w,right=0,lo=h,hi=0;
    const push=(i:number)=>{if(mask[i]){mask[i]=0;queue[n++]=i;}};
    for(let i=0;i<n;i++){
      const index=queue[i],x=index%w,y=Math.floor(index/w);
      left=Math.min(left,x);right=Math.max(right,x);lo=Math.min(lo,y);hi=Math.max(hi,y);
      if(x)push(index-1);
      if(x+1<w)push(index+1);
      if(y)push(index-w);
      if(y+1<h)push(index+w);
    }
    const width=right-left;
    if(n<minArea||width<w*.016||width>w*.25||hi-lo<h*.033||hi-lo>h*.37||n/((width+1)*(hi-lo+1))<.23)continue;
    upper.fill(h,left,right+1);lower.fill(-1,left,right+1);
    for(let i=0;i<n;i++){
      const x=queue[i]%w,y=Math.floor(queue[i]/w);
      upper[x]=Math.min(upper[x],y);lower[x]=Math.max(lower[x],y);
    }
    const points=(ys:Int32Array)=>Array.from({length:15},(_,i)=>{
      const x=Math.round(left+width*(.12+.76*i/14));
      return [x,ys[x]] as const;
    }).filter(([,y])=>y>=0&&y<h);
    const top=line(points(upper)),bottom=line(points(lower));
    if(!top||!bottom||Math.abs(top.slope)>.91||top.error>Math.max(2,width*.044))continue;
    const height=at(bottom,(left+right)/2)-at(top,(left+right)/2);
    if(height<h*.026||height>h*.33||n<(width+1)*height*.56)continue;
    result.push({left,right,top,bottom,area:n,height});
  }
  return result;
}

function stackPatches(cells:Cell[],h:number):Bay[] {
  const groups:Cell[][]=[];
  for(const cell of cells.sort((a,b)=>a.left-b.left)){
    const group=groups.find(other=>other.every(item=>Math.abs(cell.left-item.left)<Math.max(3,span(cell)*.12)&&
      Math.abs(cell.right-item.right)<Math.max(3,span(cell)*.12)));
    if(group)group.push(cell);else groups.push([cell]);
  }
  return groups.flatMap(group=>{
    const result:Bay[]=[];
    const bands:Cell[][]=[];
    for(const patch of group.sort((a,b)=>at(a.top,xMid(a))-at(b.top,xMid(b)))){
      const prev=bands.at(-1)?.at(-1);
      const gap=prev?at(patch.top,xMid(patch))-at(prev.bottom,xMid(patch)):Infinity;
      if(prev&&gap>=-2&&gap<=h*.014&&Math.abs(prev.top.slope-patch.top.slope)<.16)bands.at(-1)!.push(patch);
      else bands.push([patch]);
    }
    for(const band of bands){
      const first=band[0],last=band.at(-1)!;
      result.push({
        left:centre(band.map(patch=>patch.left)),right:centre(band.map(patch=>patch.right)),
        top:first.top,bottom:last.bottom,area:band.reduce((sum,patch)=>sum+patch.area,0),
        drawers:band.length===1?0:band.length,
      });
    }
    return result;
  });
}

function rows(bays:Bay[],w:number,h:number,expected:number):Reading[] {
  const ordered=[...bays].sort((a,b)=>a.left-b.left);
  const result:Reading[]=[];
  for(const anchor of bays.filter(bay=>bay.drawers>0)){
    const height=at(anchor.bottom,xMid(anchor))-at(anchor.top,xMid(anchor));
    if(height<h*.08||height>h*.35)continue;
    const sameSurface=ordered.filter(bay=>{
      const visible=at(bay.bottom,xMid(bay))-at(bay.top,xMid(bay));
      return bay===anchor||(span(bay)>=span(anchor)*.48&&span(bay)<=span(anchor)*2.6&&
        Math.abs(bay.top.slope-anchor.top.slope)<=.16&&
        Math.abs(at(bay.top,xMid(bay))-at(anchor.top,xMid(bay)))<=Math.max(4,height*.065)&&
        visible>=height*.28&&visible<=height*1.16);
    });
    const found=[anchor];
    for(const direction of [-1,1]){
      let edge=anchor;
      for(let step=0;step<15;step++){
        const next=sameSurface.filter(bay=>!found.includes(bay)).map(bay=>({bay,gap:direction>0?bay.left-edge.right:edge.left-bay.right}))
          .filter(({gap})=>gap>=-2&&gap<=Math.max(5,span(anchor)*.22)).sort((a,b)=>a.gap-b.gap);
        if(!next.length||next[1]&&Math.abs(next[0].gap-next[1].gap)<2)break;
        edge=next[0].bay;found.push(edge);
      }
    }
    if(found.length<3||found.reduce((n,bay)=>n+bay.drawers,0)!==expected||found.every(bay=>bay.drawers))continue;
    found.sort((a,b)=>a.left-b.left);
    if(found.at(-1)!.right-found[0].left<w*.15)continue;
    const leading=found[0],trailing=found.at(-1)!;
    if(Math.abs(anchor.top.slope)<.08)continue;
    const cut=[leading.left-1,...found.slice(0,-1).map((bay,index)=>(bay.right+found[index+1].left)/2),trailing.right+1];
    const width=cut.at(-1)!-cut[0];
    const fields=found.map((bay,i):RenderedKitchenField=>({
      type:bay.drawers?'drawer-stack':'door',...(bay.drawers&&{drawers:bay.drawers}),
      relativeWidth:Math.round(1000*(cut[i+1]-cut[i])/width),
    }));
    if(anchor.top.slope>0)fields.reverse();
    result.push({fields,bays:found,roof:anchor.top,height,score:found.length+found.reduce((n,bay)=>n+bay.area,0)/(w*h)});
  }
  return result;
}

function readIsland({data,width,height,channels}:Raster,reading:Reading):RenderedIsland|undefined {
  const luma=Uint8Array.from({length:width*height},(_,i)=>Math.round((data[i*channels]+data[i*channels+1]+data[i*channels+2])/3));
  const minY=Math.max(0,Math.floor(at(reading.roof,reading.bays.at(-1)!.right)-reading.height*.08));
  const maxY=Math.min(height-1,Math.ceil(at(reading.roof,reading.bays[0].left)+reading.height*.65));
  const minX=Math.max(0,Math.floor(reading.bays[0].left+span(reading.bays[0])*1.6));
  const mask=new Uint8Array(luma.length),queue=new Int32Array(luma.length);
  for(let y=minY;y<maxY;y++)for(let x=minX;x<width-1;x++)if(luma[y*width+x]<58)mask[y*width+x]=1;
  const candidates:{points:[number,number][];size:number}[]=[];
  for(let i=minY*width;i<maxY*width;i++){
    if(!mask[i])continue;
    let n=1,left=width,right=0,top=height,bottom=0;
    mask[i]=0;queue[0]=i;
    const push=(j:number)=>{if(mask[j]){queue[n++]=j;mask[j]=0;}};
    for(let p=0;p<n;p++){
      const j=queue[p],x=j%width,y=Math.floor(j/width);
      left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
      if(x)push(j-1);
      if(x<width-1)push(j+1);
      if(y)push(j-width);
      if(y<height-1)push(j+width);
    }
    const w=right-left,h=bottom-top;
    if(w<width*.042||w>width*.23||h<height*.017||h>height*.10||w<h*1.45||n<w*h*.27||top===minY||bottom===maxY-1)continue;
    candidates.push({points:Array.from({length:n},(_,p)=>[queue[p]%width,Math.floor(queue[p]/width)]),size:n});
  }
  const atLuma=(x:number,y:number)=>{
    x=Math.round(x);y=Math.round(y);
    return x>=0&&x<width&&y>=0&&y<height?luma[y*width+x]:undefined;
  };
  const direction=reading.roof.slope;
  const quantiles=(values:number[],lo:number,hi:number)=>{
    values.sort((a,b)=>a-b);return [values[Math.floor((values.length-1)*lo)],values[Math.floor((values.length-1)*hi)]];
  };
  const matches:{score:number;result:RenderedIsland}[]=[];
  for(const {points} of candidates.sort((a,b)=>b.size-a.size).slice(0,7)){
    const [v0,v1]=quantiles(points.map(([x,y])=>y-direction*x),.035,.965);
    const across=v1-v0;
    if(across<10)continue;
    for(let i=0;i<27;i++){
      const cross=-Math.sign(direction)*(.055+i*.014);
      const [a,b]=quantiles(points.map(([x,y])=>y-cross*x),.025,.975);
      const size=b-a;
      if(size<10)continue;
      const find=(sign:1|-1,edge:number)=>{
        let best:{u:number;score:number}|undefined;
        for(let d=Math.ceil(size*.36);d<=size*1.65;d++){
          const u=edge+sign*d,radius=Math.max(1.5,size*.065);
          let weight=0,count=0;
          for(let j=0;j<24;j++){
            const v=v0+across*(.03+.94*j/23);
            const pix=(u:number)=>{const x=(v-u)/(cross-direction);return atLuma(x,v+direction*x);};
            const inside=pix(u-sign*radius),outside=pix(u+sign*radius),middle=pix(u);
            if(inside===undefined||outside===undefined||middle===undefined||inside<74)continue;
            const strength=Math.max(inside-outside,middle-Math.max(inside,outside),Math.abs(inside-outside)*.80);
            if(strength>=28){count++;weight+=Math.min(strength,75);}
          }
          const score=weight/24;
          if(count>=17&&score>29&&(!best||score>best.score))best={u,score};
        }
        return best;
      };
      const lo=find(-1,a),hi=find(1,b);
      if(!lo||!hi)continue;
      const lengthInCooktops=(hi.u-lo.u)/size;
      if(lengthInCooktops<2||lengthInCooktops>4.5)continue;
      const position=((a+b)/2-lo.u)/(hi.u-lo.u);
      const longEdge=(edge:number,sign:1|-1)=>{
        for(let d=-across*.28;d<across*.93;d+=1.4){
          const v=edge+sign*d;
          let rim=0;
          for(let i=0;i<25;i++){
            const u=lo.u+(hi.u-lo.u)*(.08+.84*i/24);
            const pix=(v:number)=>{const x=(v-u)/(cross-direction);return atLuma(x,v+direction*x);};
            const inner=pix(v-sign*3.5),outer=pix(v+sign*3.5),middle=pix(v);
            if(inner===undefined||outer===undefined||middle===undefined)continue;
            if(Math.abs(inner-outer)>=37||middle>Math.max(inner,outer)+19)rim++;
          }
          if(rim>=14)return v;
        }
      };
      const rear=longEdge(v0,-1),front=longEdge(v1,1);
      const completeTop=rear!==undefined&&front!==undefined&&front-rear>across*1.12;
      const result={lengthInCooktops,cooktopFraction:direction<0?1-position:position,completeTop};
      matches.push({score:Math.min(lo.score,hi.score)+.28*Math.max(lo.score,hi.score),result});
    }
  }
  const best=matches.sort((a,b)=>b.score-a.score)[0];
  if(!best||matches.some(other=>other.score>best.score-2&&
    (Math.abs(other.result.cooktopFraction-best.result.cooktopFraction)>.18||
      Math.abs(other.result.lengthInCooktops-best.result.lengthInCooktops)>.45)))return;
  return best.result;
}

function cornerFromSilhouette({data,width,height,channels}:Raster,reading:Reading) {
  const left=reading.roof.slope>0;
  const end=left?reading.bays[0].left:reading.bays.at(-1)!.right;
  const mid=Math.round(at(reading.roof,end));
  const point=(x:number,y:number)=>x>=0&&x<width&&y>=0&&y<height?
    (data[(y*width+x)*channels]+data[(y*width+x)*channels+1]+data[(y*width+x)*channels+2])/3:undefined;
  let vertical=false;
  for(let offset=-9;offset<=9;offset++){
    let support=0;
    for(let i=0;i<20;i++){
      const y=Math.round(mid-reading.height*(.21+.67*i/19));
      const first=point(end+offset-7,y),second=point(end+offset+7,y),seam=point(end+offset,y);
      if(first!==undefined&&second!==undefined&&seam!==undefined&&
        (Math.abs(first-second)>42||Math.min(first,second)>seam+13))support++;
    }
    if(support>=15){vertical=true;break;}
  }
  if(!vertical)return;
  const sign=left?-1:1;
  for(let vertical=Math.max(13,Math.floor(mid-reading.height*2.7));vertical<mid-reading.height*.60;vertical+=3)
    for(let slope=.065;slope<.51;slope+=.024){
      let contrast=0;
      for(let i=0;i<21;i++){
        const dx=width*(.028+.145*i/20),x=Math.round(end+sign*dx),y=Math.round(vertical+slope*dx);
        const above=point(x,y-8),below=point(x,y+8);
        if(above!==undefined&&below!==undefined&&above>below+21)contrast++;
      }
      if(contrast>=17)return left?'right' as const:'left' as const;
    }
}

function readRenderedSink({data,width,height,channels}:Raster,reading:Reading) {
  const left=reading.bays[0].left,right=reading.bays.at(-1)!.right;
  const gamut=(x:number,y:number)=>{
    if(x<0||x>=width||y<0||y>=height)return false;
    const offset=(y*width+x)*channels,r=data[offset],g=data[offset+1],b=data[offset+2];
    return r-b>31&&g-b>15&&r>=74&&r>=g-1&&r-g<=69;
  };
  const clusters:{xs:number[];pixels:number[]}[]=[];
  for(let x=left;x<=right;x++){
    const roof=Math.round(at(reading.roof,x)),pix=[];
    for(let y=Math.floor(roof-reading.height*.45);y<roof+2;y++)if(gamut(x,y))pix.push(y);
    if(pix.length<3)continue;
    const prev=clusters.at(-1);
    if(prev&&x-prev.xs.at(-1)!<=Math.max(5,(right-left)*.035)){
      prev.xs.push(x);prev.pixels.push(...pix);
    } else clusters.push({xs:[x],pixels:pix});
  }
  const supported=clusters.filter(({xs,pixels})=>{
    const a=xs[0],b=xs.at(-1)!,span=b-a;
    if(span<(right-left)*.13||span>(right-left)*.51||xs.length<span*.67||pixels.length<span*6)return false;
    const below=[...pixels].sort((x,y)=>x-y),top=below[Math.floor((below.length-1)*.20)];
    let rising=0;
    for(let y=Math.floor(top-reading.height*.33);y<top-reading.height*.055;y++){
      let hits=0;
      for(let x=Math.floor(a-span*.08);x<=b+span*.08;x++)if(gamut(x,y))hits++;
      if(hits>=2&&hits<span*.30)rising++;
    }
    return rising>=reading.height*.095;
  });
  if(supported.length!==1)return;
  const observed=supported[0].xs;
  const centre=(observed[0]+observed.at(-1)!)/2;
  return {centreFraction:reading.roof.slope<0?(centre-left)/(right-left):(right-centre)/(right-left)};
}

/** In a flat-shaded perspective, read the coplanar panels from their own visible fillings. */
export async function readRenderedKitchen(image:Buffer,expectedDrawers:number){
  if(!Number.isSafeInteger(expectedDrawers)||expectedDrawers<2||expectedDrawers>20)return;
  const {data,info:{width,height,channels}}=await sharp(image,{limitInputPixels:16_000_000}).rotate()
    .resize({width:1260,height:1050,fit:'inside',withoutEnlargement:true}).removeAlpha().toColourspace('srgb').raw()
    .toBuffer({resolveWithObject:true});
  if(width<350||height<300)return;
  const raster={data,width,height,channels},hist=new Uint32Array(256);
  for(let i=Math.floor(height*.33)*width;i<width*height;i++){
    const r=data[i*channels],g=data[i*channels+1],b=data[i*channels+2];
    if(Math.max(r,g,b)-Math.min(r,g,b)<=21)hist[Math.round((r+g+b)/3)]++;
  }
  const shades:number[]=[];
  for(const tone of Array.from({length:175},(_,i)=>50+i).sort((a,b)=>hist[b]-hist[a])){
    if(hist[tone]<width*height*.00085)break;
    if(shades.every(value=>Math.abs(value-tone)>7))shades.push(tone);
    if(shades.length>=9)break;
  }
  const readings=shades.flatMap(shade=>[8,11].flatMap(range=>rows(stackPatches(flatPatches(raster,shade,range),height),width,height,expectedDrawers)))
    .sort((a,b)=>b.score-a.score);
  const best=readings[0];
  if(!best)return;
  const equivalent=(other:Reading)=>other.fields.length===best.fields.length&&other.fields.every((field,i)=>
    field.type===best.fields[i].type&&field.drawers===best.fields[i].drawers&&Math.abs(field.relativeWidth-best.fields[i].relativeWidth)<=31)&&
    Math.abs(other.bays[0].left-best.bays[0].left)<width*.022;
  if(readings.some(other=>other.score>best.score-1&&!equivalent(other)))return;
  return {fields:best.fields,island:readIsland(raster,best),corner:cornerFromSilhouette(raster,best),sink:readRenderedSink(raster,best)};
}

export async function discoverRenderedKitchenFrontage(image:Buffer,expectedDrawers:number) {
  return (await readRenderedKitchen(image,expectedDrawers))?.fields;
}
