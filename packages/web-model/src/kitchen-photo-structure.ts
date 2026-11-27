import sharp from 'sharp';
import type { GlassQuad } from './kitchen-glazing-optics.js';
import { readIslandScreen } from './kitchen-island-screen-optics.js';

type Raster={pixels:Uint8Array;width:number;height:number};
type Edge={a:number;b:number;quality:number;at:(x:number)=>number};

function pixel({pixels,width,height}:Raster,x:number,y:number){
  x=Math.round(x);y=Math.round(y);
  return x>=0&&x<width&&y>=0&&y<height?pixels[y*width+x]:undefined;
}

function contrast(raster:Raster,x:number,y:number,polarity:1|-1) {
  let above=0,below=0;
  for(let d=4;d<=9;d++){
    const a=pixel(raster,x,y-d),b=pixel(raster,x,y+d);
    if(a===undefined||b===undefined)return 0;
    above+=a;below+=b;
  }
  return polarity*(above-below)/6;
}

function crispContrast(raster:Raster,x:number,y:number,polarity:1|-1){
  let score=0;
  for(let offset=1;offset<=4;offset++){
    const above=pixel(raster,x,y-offset),below=pixel(raster,x,y+offset);
    if(above===undefined||below===undefined)return 0;
    score+=polarity*(above-below);
  }
  return score/4;
}

function fitRim(raster:Raster,first:readonly [number,number],last:readonly [number,number],reach:number,polarity:1|-1):Edge|undefined{
  const dx=last[0]-first[0];
  if(dx<=0)return;
  let best:Edge|undefined;
  for(let a=-reach;a<=reach;a+=2)for(let b=-reach;b<=reach;b+=2){
    const from=first[1]+a,to=last[1]+b;
    if(Math.abs(from-to)/dx>.46)continue;
    const at=(x:number)=>from+(to-from)*(x-first[0])/dx;
    let score=0,count=0;
    for(let i=0;i<26;i++){
      const x=first[0]+dx*(.07+.86*i/25),wide=contrast(raster,x,at(x),polarity);
      const fine=crispContrast(raster,x,at(x),polarity);
      if(wide>19&&fine>10){count++;score+=Math.min(wide,92)*.35+Math.min(fine,90)*.65;}
    }
    const quality=score/26-(Math.abs(a)+Math.abs(b))*.024;
    if(count>=20&&quality>24&&(!best||quality>best.quality))best={a:from,b:to,quality,at};
  }
  return best;
}

function matchOpening(raster:Raster,quad:GlassQuad,maximumReach=51){
  const [tl,tr,br,bl]=quad;
  const span=tr[0]-tl[0],height=(bl[1]+br[1]-tl[1]-tr[1])/2;
  if(span<Math.max(80,raster.width*.11)||height<28||span/height<1.25||span/height>6||
    quad.some(([x,y])=>x<1||x>=raster.width||y<1||y>=raster.height))return;
  const reach=Math.min(maximumReach,Math.max(8,Math.round(height*.58)));
  const roof=fitRim(raster,tl,tr,reach,1),sill=fitRim(raster,bl,br,reach,-1);
  if(!roof||!sill||Math.min(sill.a-roof.a,sill.b-roof.b)<height*.57)return;
  const tolerance=Math.round(Math.min(36,span*.14));
  const good=(x:number)=>contrast(raster,x,roof.at(x),1)>=22&&contrast(raster,x,sill.at(x),-1)>=16;
  const region=Array.from({length:Math.ceil(span)+2*tolerance+1},(_,i)=>Math.max(1,Math.round(tl[0]-tolerance))+i);
  const stable=region.filter(x=>[x-4,x-2,x,x+2,x+4].filter(good).length>=3);
  const groups:number[][]=[];
  for(const x of stable){
    if(x-(groups.at(-1)?.at(-1)??-Infinity)<=Math.max(13,span*.067))groups.at(-1)!.push(x);
    else groups.push([x]);
  }
  const core=groups.filter(xs=>xs.at(-1)!-xs[0]>span*.78).sort((a,b)=>b.length-a.length);
  if(core.length!==1)return;
  const left=core[0][0]-1,right=core[0].at(-1)!+1;
  if(right-left<span*.82||right-left>span*1.25)return;
  const bounds:GlassQuad=[[left,roof.at(left)],[right,roof.at(right)],[right,sill.at(right)],[left,sill.at(left)]];
  return {bounds,quality:roof.quality+sill.quality};
}

function globalKitchenRims(raster:Raster){
  const {width,height}=raster,step=Math.max(3,Math.round(width/250));
  type Rim={x0:number;x1:number;m:number;y:number;score:number};
  const roofs:Rim[]=[],sills:Rim[]=[];
  const distinct=(items:Rim[],next:Rim)=>{
    const similar=items.findIndex(old=>Math.abs(old.x0-next.x0)<width*.055&&Math.abs(old.x1-next.x1)<width*.055&&
      Math.abs((old.y+old.m*(next.x0-width/2))-(next.y+next.m*(next.x0-width/2)))<9);
    if(similar<0)items.push(next);else if(items[similar].score<next.score)items[similar]=next;
  };
  for(let slope=-.39;slope<=.40;slope+=.035){
    for(let y=height*.075;y<height*.51;y+=step){
      const possible=[{start:0,last:0,total:0,count:0},{start:0,last:0,total:0,count:0}];
      const save=(i:0|1)=>{
        const row=possible[i],distance=row.last-row.start;
        if(row.count>=14&&distance>=width*.125&&distance<=width*.68&&row.count*step>=distance*.67)
          distinct(i===0?roofs:sills,{x0:row.start,x1:row.last,m:slope,y,score:row.total*step/width});
        possible[i]={start:0,last:0,total:0,count:0};
      };
      for(let x=step;x<width-step;x+=step){
        const yy=y+slope*(x-width/2);
        const wide=contrast(raster,x,yy,1),fine=crispContrast(raster,x,yy,1);
        for(const i of [0,1] as const){
          const v=i===0?1:-1;
          const threshold=i===0?27:20;
          if(v*wide<threshold||v*fine<10)continue;
          if(possible[i].count&&x-possible[i].last>width*.029)save(i);
          const row=possible[i];
          if(!row.count)row.start=x;
          row.last=x;row.count++;row.total+=Math.min(72,v*wide*.4+v*fine*.6);
        }
      }
      save(0);save(1);
    }
  }
  const pairs:{quad:GlassQuad;score:number}[]=[];
  for(const roof of roofs.sort((a,b)=>b.score-a.score).slice(0,65))for(const sill of sills.sort((a,b)=>b.score-a.score).slice(0,65)){
    if(Math.abs(roof.m-sill.m)>.18)continue;
    const x0=Math.max(roof.x0,sill.x0),x1=Math.min(roof.x1,sill.x1),span=x1-x0;
    if(span<width*.115||span<.69*Math.max(roof.x1-roof.x0,sill.x1-sill.x0))continue;
    const top=(x:number)=>roof.y+roof.m*(x-width/2),bottom=(x:number)=>sill.y+sill.m*(x-width/2);
    if(Math.min(bottom(x0)-top(x0),bottom(x1)-top(x1))<span*.15||
      Math.max(bottom(x0)-top(x0),bottom(x1)-top(x1))>span*.57)continue;
    pairs.push({quad:[[x0,top(x0)],[x1,top(x1)],[x1,bottom(x1)],[x0,bottom(x0)]],score:(roof.score+sill.score)*span/width});
  }
  const found=pairs.sort((a,b)=>b.score-a.score).slice(0,32).flatMap(({quad})=>{
    const fitted=matchOpening(raster,quad,14);
    if(!fitted||!paneCount(raster,fitted.bounds)||!darkStack(raster,fitted.bounds))return [];
    return [fitted];
  }).sort((a,b)=>b.quality-a.quality);
  const best=found[0];
  if(!best||found.some(other=>other.quality>best.quality*.85&&
    Math.abs(other.bounds[0][0]-best.bounds[0][0])>width*.11))return;
  return best;
}

type Stripe = {left:number;right:number;first:number;last:number;count:number};
function darkStack(raster:Raster,quad:GlassQuad) {
  const [tl,tr,br,bl]=quad,span=tr[0]-tl[0],rise=(bl[1]+br[1]-tl[1]-tr[1])/2;
  const left=Math.ceil(tl[0]+span*.05),right=Math.floor(tr[0]-span*.05);
  const first=Math.max(0,Math.ceil(Math.max(bl[1],br[1])+rise*.48));
  const last=Math.min(raster.height-1,Math.floor(Math.min(bl[1],br[1])+rise*3.9));
  const stripes:Stripe[]=[];
  for(let y=first;y<=last;y++){
    let start=-1;
    for(let x=left;x<=right;x++){
      const dark=(pixel(raster,x,y)??255)<88;
      if(dark&&start<0)start=x;
      if((!dark||x===right)&&start>=0){
        const width=x-start,centre=(start+x)/2;
        if(width>=span*.105&&width<=span*.34&&
          (pixel(raster,start-6,y)??0)>117&&(pixel(raster,x+6,y)??0)>117){
          const match=stripes.find(s=>y-s.last<=3&&y>s.last&&Math.abs((s.left+s.right)/2-centre)<span*.04);
          if(match){
            match.left=(match.left*match.count+start)/(match.count+1);
            match.right=(match.right*match.count+x)/(match.count+1);
            match.last=y;match.count++;
          }else stripes.push({left:start,right:x,first:y,last:y,count:1});
        }
        start=-1;
      }
    }
  }
  const groups:Stripe[][]=[];
  for(const stripe of stripes.filter(s=>s.count>=Math.max(8,rise*.14)).sort((a,b)=>a.first-b.first)){
    const group=groups.find(items=>items.every(item=>Math.abs((item.left+item.right-stripe.left-stripe.right)/2)<span*.055&&
      Math.abs((item.right-item.left)-(stripe.right-stripe.left))<span*.12));
    if(group)group.push(stripe);else groups.push([stripe]);
  }
  const verified=[];
  for(const group of groups){
    if(group.length<2)continue;
    const left=group.reduce((sum,part)=>sum+part.left,0)/group.length;
    const right=group.reduce((sum,part)=>sum+part.right,0)/group.length;
    const bands:{first:number;last:number}[]=[];
    for(let y=Math.min(...group.map(part=>part.first))-4;y<=Math.max(...group.map(part=>part.last))+10;y++){
      let dark=0;
      for(let i=0;i<21;i++){
        const x=left+(right-left)*(.10+.80*i/20);
        if((pixel(raster,x,y)??255)<93)dark++;
      }
      if(dark<14||(pixel(raster,left-7,y)??0)<108||(pixel(raster,right+7,y)??0)<108)continue;
      const previous=bands.at(-1);
      if(previous&&y-previous.last<=Math.max(4,rise*.115))previous.last=y;
      else bands.push({first:y,last:y});
    }
    const robust=bands.filter(part=>part.last-part.first>=rise*.19);
    if(robust.length!==2)continue;
    const [upper,bottom]=robust,gap=bottom.first-upper.last;
    const h0=upper.last-upper.first+1,h1=bottom.last-bottom.first+1;
    if(h0<h1*.77&&gap<=rise*.38&&h1>=rise*.47){
      const u=((left+right)/2-tl[0])/span;
      const g=(bl[1]-tl[1])/(br[1]-tr[1])-1;
      const crownBottom=bl[1]+u*(br[1]-bl[1]), crownTop=tl[1]+u*(tr[1]-tl[1]);
      if(Math.abs(g)<=.42&&crownBottom>crownTop)verified.push({upper:'compact-device' as const,fraction:u/(1+g*(1-u)),
        bottomBelowGlazing:(bottom.last-crownBottom)/(crownBottom-crownTop)});
    }
  }
  if(verified.length===1)return verified[0];
}

function paneCount(raster:Raster,quad:GlassQuad) {
  const [tl,tr,br,bl]=quad,span=tr[0]-tl[0];
  const offset=Math.max(3,Math.round(span*.028));
  const samples:number[]=[];
  const bands:number[][]=[];
  for(let x=Math.ceil(tl[0]+span*.09);x<=tr[0]-span*.09;x++){
    const u=(x-tl[0])/span,top=tl[1]+u*(tr[1]-tl[1]),bottom=bl[1]+u*(br[1]-bl[1]);
    samples.length=0;
    for(let i=0;i<24;i++){
      const y=top+(bottom-top)*(.17+i*.64/23);
      const left=pixel(raster,x-offset,y),right=pixel(raster,x+offset,y);
      const c=(pixel(raster,x-1,y)??0)+(pixel(raster,x,y)??0)+(pixel(raster,x+1,y)??0);
      if(left!==undefined&&right!==undefined)samples.push(Math.min(left,right)-c/3);
    }
    if(samples.filter(value=>value>9).length<samples.length*.56||
      [...samples].sort((a,b)=>a-b)[Math.floor(samples.length/2)]<11)continue;
    if(x-(bands.at(-1)?.at(-1)??-Infinity)<=1)bands.at(-1)!.push(x);
    else bands.push([x]);
  }
  const rails=bands.filter(strip=>strip.length>=Math.max(3,Math.ceil(span*.015))&&strip.length<=span*.07);
  const anchors=[tl[0],...rails.map(strip=>(strip[0]+strip.at(-1)!)/2),tr[0]];
  if(rails.length<1||rails.length>7||anchors.some((x,i)=>i>0&&x-anchors[i-1]<span*.095))return;
  const leftHeight=bl[1]-tl[1],rightHeight=br[1]-tr[1],g=leftHeight/rightHeight-1;
  if(leftHeight<20||rightHeight<20||Math.abs(g)>.42)return;
  const seams=anchors.map(x=>{
    const u=(x-tl[0])/span;return u/(1+g*(1-u));
  });
  return seams.slice(1).map((end,i)=>end-seams[i]);
}

function cornerNiche(raster:Raster,quad:GlassQuad){
  const [tl,tr,br,bl]=quad,width=tr[0]-tl[0];
  const candidates:{side:'left'|'right';widthFraction:number;topBelowGlazing:number;score:number}[]=[];
  for(const side of ['left','right'] as const){
    const from=side==='left'?tl[0]:tr[0],direction=side==='left'?1:-1;
    const base=side==='left'?bl[1]:br[1],rise=side==='left'?bl[1]-tl[1]:br[1]-tr[1];
    const at=(u:number,y:number)=>pixel(raster,from+direction*u*width,y)??0;
    for(let end=.13;end<=.30;end+=.004)for(let y=Math.ceil(base+.8*rise);y<base+2.14*rise;y++){
      let transition=0,cut=0;
      for(let k=0;k<9;k++){
        const u=.035+(end-.055)*k/8,above=at(u,y-5),below=at(u,y+4);
        if(above-below>24&&below<122){transition+=above-below;cut++;}
      }
      if(cut<7)continue;
      let jamb=0,contrast=0;
      for(let k=0;k<24;k++){
        const v=y+3+k*rise*.035;
        const rim=at(end,v),outer=at(end+.018,v);
        if(outer-rim>38&&outer>115){jamb++;contrast+=Math.min(105,outer-rim);}
      }
      if(jamb<15)continue;
      const g=(bl[1]-tl[1])/(br[1]-tr[1])-1;
      const fraction=side==='left'?end/(1+g*(1-end)):1-(1-end)/(1+g*end);
      candidates.push({side,widthFraction:fraction,topBelowGlazing:(y-base)/rise,score:transition/9+contrast/24});
    }
  }
  const best=candidates.sort((a,b)=>b.score-a.score)[0];
  return best&&candidates.every(candidate=>candidate.side===best.side||candidate.score<best.score*.78)?best:undefined;
}

/** Recover the enclosing glazing plane and, when visible, the upper compact appliance and the oven beneath it. */
export async function readKitchenPhotoStructure(image:Buffer,hint?:GlassQuad){
  const {data,info:{width,height,channels}}=await sharp(image,{limitInputPixels:12_000_000}).rotate()
    .greyscale().raw().toBuffer({resolveWithObject:true});
  const pixels=Uint8Array.from({length:width*height},(_,i)=>data[i*channels]);
  const raster={pixels,width,height};
  const normalized=hint?.map(([x,y])=>[x*width/1000,y*height/1000]) as GlassQuad|undefined;
  const best=hint&&normalized?[matchOpening(raster,normalized),matchOpening(raster,hint)].filter(
    (result):result is NonNullable<typeof result>=>!!result).sort((a,b)=>b.quality-a.quality)[0]:globalKitchenRims(raster);
  if(!best)return;
  const ratios=paneCount(raster,best.bounds);
  const niche=cornerNiche(raster,best.bounds);
  return {glazing:best.bounds.map(([x,y])=>[x*1000/width,y*1000/height]) as unknown as GlassQuad,
    panes:ratios?.length,ratios,stack:darkStack(raster,best.bounds),niche,
    islandScreen:niche&&readIslandScreen(raster,best.bounds,niche.side)};
}
