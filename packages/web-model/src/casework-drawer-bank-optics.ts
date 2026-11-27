import sharp from 'sharp';

type RowMark = { y:number; left:number; right:number; };
type Point=[number,number];
const median=(values:number[])=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];

/** Recover the facade search window from repeated dark openings when a first view includes the side. */
export async function locateDrawerNotchPlanes(bytes:Buffer, area:readonly [number,number,number,number], expected?:number) {
  const {data,info}=await sharp(bytes,{limitInputPixels:40_000_000}).rotate().greyscale().raw().toBuffer({resolveWithObject:true});
  const l=Math.max(3,Math.floor(area[0])),t=Math.max(0,Math.floor(area[1])),r=Math.min(info.width-3,Math.ceil(area[2])),
    b=Math.min(info.height,Math.ceil(area[3])),w=r-l,h=b-t;
  if(w<75||h<150||w*h>3_500_000)return [];
  const at=(x:number,y:number)=>data[y*info.width+x];
  const components:RowMark[][]=[];
  let active:RowMark[][]=[];
  for(let y=t;y<b;y++){
    active=active.filter(row=>y-row.at(-1)!.y<=3);
    let start=-1;
    for(let x=l;x<=r;x++){
      if(x<r&&at(x,y)<108){if(start<0)start=x;continue;}
      if(start<0)continue;
      const a=start,width=x-a;start=-1;
      if(a<=l||x>=r||width<Math.max(8,w*.018)||width>w*.18)continue;
      const stride=Math.max(2,Math.round(width*.15));
      if(a-2*stride<l||x+2*stride>r)continue;
      const outside=Math.min((at(a-stride,y)+at(a-2*stride,y))/2,(at(x+stride,y)+at(x+2*stride,y))/2);
      if(outside<119||outside-at(a+Math.floor(width/2),y)<44)continue;
      const mark={left:a,right:x,y};
      const group=active.find(row=>{
        const last=row.at(-1)!;
        return last.y!==y&&Math.abs(last.left+last.right-a-x)<Math.max(7,width*.68);
      });
      if(group)group.push(mark);
      else {const row=[mark];active.push(row);components.push(row);}
    }
  }
  const slots=components.filter(row=>row.length>=Math.max(5,h*.005)&&row.at(-1)!.y-row[0].y<=h*.06).map(row=>({
    x:median(row.map(mark=>(mark.left+mark.right)/2)),y:row[0].y,width:median(row.map(mark=>mark.right-mark.left)), depth:row.length,
  })).sort((a,b)=>a.y-b.y);
  if(slots.length>140)return [];
  const chains:{slots:typeof slots;score:number}[]=[];
  for(let i=0;i<slots.length;i++)for(let j=i+2;j<slots.length;j++){
    const first=slots[i],last=slots[j],rise=last.y-first.y;
    if(rise<h*.30||Math.abs(last.x-first.x)>rise*.28||Math.max(first.width,last.width)>Math.min(first.width,last.width)*1.55)continue;
    const width=(first.width+last.width)/2,slope=(last.x-first.x)/rise;
    const chain=slots.slice(i,j+1).filter(part=>Math.abs(part.x-first.x-slope*(part.y-first.y))<=width*.25&&
      part.width>=width*.57&&part.width<=width*1.55);
    if(chain.length<(expected??3)||chain.length>12||expected!==undefined&&chain.length!==expected)continue;
    const gaps=chain.slice(1).map((mark,k)=>mark.y-chain[k].y);
    if(Math.min(...gaps)<h*.048||Math.max(...gaps)>Math.min(...gaps)*2.8)continue;
    const extension=median(gaps.slice(-2)), bottom=last.y+extension;
    if(bottom>b+h*.08||bottom-first.y>h*1.03)continue;
    const contained=slots.some(part=>part.y<first.y&&first.y-part.y<extension*1.25&&part.width>width*.64&&
      Math.abs(part.x-first.x-slope*(part.y-first.y))<width*.22);
    if(contained)continue;
    const score=rise*width*(1+chain.length*.24);
    chains.push({slots:chain,score});
  }
  const result:Point[][]=[];
  for(const {slots:chain} of chains.sort((a,b)=>b.score-a.score).slice(0,2)){
    const start=chain[0],end=chain.at(-1)!, pitch=median(chain.slice(-3).slice(1).map((part,i)=>part.y-chain[chain.length-3+i].y));
    const slope=(end.x-start.x)/(end.y-start.y), span=median(chain.map(part=>part.width));
    const top=start.y-Math.max(3,span*.10),bottom=Math.min(info.height-1,end.y+pitch);
    for(const ratio of [2.8,3.2,2.5]){
      const half=span*ratio/2;
      const xAt=(y:number)=>start.x+(y-start.y)*slope;
      const bounds:Point[]=[[xAt(top)-half,top],[xAt(top)+half,top],[xAt(bottom)+half,bottom],[xAt(bottom)-half,bottom]];
      if(bounds.every(([x,y])=>x>=0&&x<info.width&&y>=0&&y<info.height))result.push(bounds);
    }
  }
  return result;
}

/** Read the local cavities of an already identified stack; broad seam shadows alone do not qualify. */
export async function observeDrawerNotchRows(rectified:Buffer,count?:number) {
  const {data,info}=await sharp(rectified,{limitInputPixels:4_000_000}).resize({width:600,height:900,fit:'inside'}).greyscale()
    .raw().toBuffer({resolveWithObject:true});
  const {width,height}=info;
  if(width<82||height<140||count!==undefined&&count<3)return;
  const marks:RowMark[]=[];
  const left=Math.ceil(width*.20), right=Math.floor(width*.75);
  for(let y=0;y<height*.96;y++){
    const row=y*width, tones=[...data.subarray(row+Math.floor(width*.22),row+right)].sort((a,b)=>a-b);
    const dark=tones[Math.floor(tones.length*.83)]-36;
    let start=-1, best:RowMark|undefined;
    for(let x=left;x<=right;x++){
      if(x<right&&data[row+x]<dark){if(start<0)start=x;continue;}
      if(start<0)continue;
      const span=x-start;
      if(start>left&&x<right&&span>=width*.13&&span<=width*.47&&(!best||span>best.right-best.left))
        best={y,left:start,right:x};
      start=-1;
    }
    if(best)marks.push(best);
  }
  const groups:RowMark[][]=[];
  for(const mark of marks){
    const last=groups.at(-1);
    if(last&&mark.y-last.at(-1)!.y<=Math.max(3,height*.013))last.push(mark);
    else groups.push([mark]);
  }
  const slots=groups.filter(group=>group.length>=height*.010&&group.at(-1)!.y-group[0].y<=height*.077);
  if(slots.length<3||slots.length>12||count!==undefined&&slots.length!==count)return;
  const positions=slots.map(group=>group[0].y), depths=slots.map(group=>group.at(-1)!.y-group[0].y+1);
  const centers=slots.map(group=>median(group.map(mark=>(mark.left+mark.right)/2)));
  const direction=(centers.at(-1)!-centers[0])/(positions.at(-1)!-positions[0]);
  if(positions[0]>height*.13||positions.at(-1)!>height*.91||centers.some((x,i)=>Math.abs(x-centers[0]-direction*(positions[i]-positions[0]))>width*.095))return;
  const pitches=positions.slice(1).map((y,i)=>y-positions[i]);
  if(pitches.some(pitch=>pitch<height*.045)||Math.max(...depths)>Math.min(...depths)*2.6)return;
  const joint=positions.at(-1)!+median(pitches.slice(-2));
  // The last physical facade boundary can differ from the preliminary crop's bottom (which may include part of the base).
  const estimated=joint>=height*.87&&joint<=height*.985?joint:height;
  let bottom=estimated, best=0;
  for(let y=Math.max(Math.ceil(positions.at(-1)!+height*.065),Math.ceil(estimated-height*.035));y<Math.min(height-4,estimated+height*.035);y++){
    for(let slope=-.27;slope<=.28;slope+=.035){
      const rows:number[]=[];
      for(let x=Math.floor(width*.22);x<width*.60;x+=2){
        const at=Math.round(y+slope*(x-width*.41));
        if(at>=4&&at<height-4)rows.push(data[(at+3)*width+x]-data[(at-3)*width+x]);
      }
      if(!rows.length)continue;
      const value=median(rows), agreement=rows.filter(delta=>Math.sign(value)*delta>7).length/rows.length;
      const score=agreement>=.70?Math.abs(value)*agreement/(1+Math.abs(y-estimated)/(height*.036)):0;
      if(score>best&&score>=18){best=score;bottom=y;}
    }
  }
  const usable=bottom-positions[0];
  if(usable<height*.78)return;
  const proportions=[...pitches,bottom-positions.at(-1)!].map(pitch=>pitch/usable);
  if(Math.max(...proportions)>Math.min(...proportions)*2.8||proportions.some(span=>span<.055))return;
  return { count:slots.length, seams:positions.slice(1).map(mark=>(mark-positions[0])/usable),topRatio:positions[0]/height,bottomRatio:bottom/height,
    bottomConfirmed:best>0,
    centers:centers.map((x,i):[number,number]=>[x/width,(positions[i]+depths[i]/2)/height]),
    notchWidth:median(slots.map(group=>median(group.map(mark=>mark.right-mark.left))))/width,
    notchDepth:median(depths)/usable };
}

/** Locate actual fascia joints away from the recesses on a frontal view. */
export async function refineFrontalDrawerSeams(rectified:Buffer, rows:NonNullable<Awaited<ReturnType<typeof observeDrawerNotchRows>>>) {
  const {data,info}=await sharp(rectified,{limitInputPixels:4_000_000}).resize({width:600,height:900,fit:'inside'}).greyscale()
    .raw().toBuffer({resolveWithObject:true});
  const {width,height}=info,bank=rows.bottomRatio-rows.topRatio;
  const expected=[0,...rows.seams,1].map(position=>(rows.topRatio+position*bank)*height);
  const scan=[...Array.from({length:32},(_,i)=>Math.round(width*(.09+.17*i/31))),
    ...Array.from({length:32},(_,i)=>Math.round(width*(.72+.15*i/31)))];
  const step=Math.max(3,Math.round(height*.0035));
  const v=(x:number,y:number)=>data[y*width+x];
  const joints=expected.map((before,i)=>{
    const reach=height*(i===expected.length-1?.045:.022);
    let best:{y:number;score:number}|undefined;
    for(let y=Math.max(step+3,Math.floor(before-reach));y<Math.min(height-step-3,before+reach);y++){
      for(const slope of [-.035,-.018,0,.018,.035]){
        const signal=scan.flatMap(x=>{
          const at=Math.round(y+slope*(x-width/2));
          if(at<step||at>=height-step)return [];
          return [Math.min(v(x,at-step),v(x,at+step))-v(x,at)];
        });
        if(signal.length<54||signal.filter(value=>value>11).length<signal.length*.65)continue;
        const strength=median(signal)/(1+Math.abs(before-y)/reach*.30);
        if(strength>=14&&(!best||strength>best.score))best={y,score:strength};
      }
    }
    return best?.y;
  });
  if(joints.some(joint=>joint===undefined))return rows;
  const landmarks=joints as number[],lo=landmarks[0],hi=landmarks.at(-1)!,length=hi-lo;
  if(length<height*.75||landmarks.some((at,i)=>i>0&&at-landmarks[i-1]<height*.04))return rows;
  return {...rows,topRatio:lo/height,bottomRatio:hi/height,bottomConfirmed:true,
    seams:landmarks.slice(1,-1).map(f=> (f-lo)/length),notchDepth:rows.notchDepth*bank*height/length};
}

/** A lower strip is part of the shell only when the last drawer joint is followed by one thin board edge. */
export async function readBottomCarcaseRim(bytes:Buffer, plane: readonly (readonly [number,number])[], seam:number,
  hint:readonly [number,number,number,number], pixelsPerMm:number) {
  const {data,info}=await sharp(bytes,{limitInputPixels:40_000_000}).rotate().greyscale().raw().toBuffer({resolveWithObject:true});
  const margin=Math.max(3,pixelsPerMm*7);
  if(Math.abs(seam-hint[1])>margin||pixelsPerMm<.18)return;
  const left=Math.max(hint[0],plane[3][0]), right=Math.min(hint[2],plane[2][0]);
  if(right-left<45)return;
  const earliest=Math.ceil(seam+Math.max(3,pixelsPerMm*7));
  const latest=Math.min(info.height-11,Math.floor(seam+pixelsPerMm*37),Math.ceil(hint[3]+margin));
  const average=(x:number,y:number)=> (data[y*info.width+x-1]+data[y*info.width+x]+data[y*info.width+x+1])/3;
  const edges=Array.from({length:21},(_,i)=>Math.round(left+(right-left)*(.13+.71*i/20))).flatMap(x=>{
    if(x<2||x>=info.width-2)return [];
    const joint=Math.round(seam);
    const stock=median([2,4,6].map(offset=>average(x,joint+offset)));
    let edge: { y:number; contrast:number } | undefined;
    for(let y=earliest;y<=latest;y++){
      const inside=(average(x,y-2)+average(x,y-3))/2;
      const contrast=inside-(average(x,y+2)+average(x,y+3))/2;
      if(Math.abs(contrast)<25||Math.abs(inside-stock)>Math.max(23,Math.abs(contrast)*.20))continue;
      const contrastContinues=[5,8,10].every(offset=>(inside-average(x,y+offset))*Math.sign(contrast)>=Math.abs(contrast)*.45);
      if(contrastContinues&&(!edge||Math.abs(contrast)>Math.abs(edge.contrast)))edge={y,contrast};
    }
    return edge?[edge]:[];
  });
  if(edges.length<16)return;
  const polarity=Math.sign(median(edges.map(edge=>edge.contrast)));
  const consistent=edges.filter(edge=>Math.sign(edge.contrast)===polarity).map(edge=>edge.y);
  if(consistent.length<16)return;
  const at=median([...consistent]), spread=Math.max(2,pixelsPerMm*7);
  if(consistent.filter(y=>Math.abs(y-at)<=spread).length<16||at-seam<pixelsPerMm*8||at-seam>pixelsPerMm*32)return;
  return { outerEdgePx:at,visibleRimMm:(at-seam)/pixelsPerMm };
}
