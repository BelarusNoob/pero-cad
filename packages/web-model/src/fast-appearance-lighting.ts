import { locateRoundFixture } from './fast-appearance-topology.js';
import type { FastPerception } from './fast-perception.js';
import { photoSeam, type PhotoRaster } from './photo-raster-edges.js';
import type { SourceNote } from './reference-context.js';

type Box = FastPerception['blocks'][number]['bbox'];
const span = (box:Box, axis:0|1) => box[axis+2]-box[axis];
const overlapX = (a:Box,b:Box) => Math.min(a[2],b[2])-Math.max(a[0],b[0]);
const roundSpecified = /(?:кругл|точечн|потолочн)\p{L}*\s+(?:встроенн\p{L}*\s+)?(?:светильник|ламп)\p{L}*|(?:светильник|ламп)\p{L}*\s+кругл\p{L}*\s+форм\p{L}*|\b(?:downlight|spotlight)s?\b/iu;

function changesMaterial(image:PhotoRaster,x0:number,x1:number,y:number) {
  const color=(x:number,row:number)=>{
    const at=(row*image.width+x)*3, r=image.data[at], g=image.data[at+1], b=image.data[at+2];
    return {light:.26*r+.58*g+.16*b,chroma:(r-b)/Math.max(1,r+g+b)};
  };
  let votes=0, samples=0;
  for(let x=Math.ceil(x0);x<x1;x+=Math.max(1,Math.round((x1-x0)/40))){
    const pale=color(x,y-7), wood=color(x,y+7), farther=color(x,y+13);
    if(pale.light>Math.max(wood.light,farther.light)+21&&Math.min(wood.chroma,farther.chroma)-pale.chroma>=.035)votes++;
    samples++;
  }
  return votes>=samples*.62;
}

/** Keep a visual fixture on its actual mounting surface on initial reads and construction edits. */
export function refinePhotoLightOwnership(layout:FastPerception,image:PhotoRaster,brief='',notes:readonly SourceNote[]=[]) {
  const signed=[brief,...notes.filter(note=>note.role==='specification'&&(!note.needsOriginal||note.transcribed)).flatMap(note=>note.requirements)];
  if(signed.flatMap(text=>text.split(/[.!?;\n]/u)).some(line=>roundSpecified.test(line)&&
    !/\bno\b|без\s+|не\s+(?:нуж|став|добав|предусматр)/iu.test(line)))return;
  const pixels=(box:Box)=>box.map((v,i)=>Math.round(v*(i%2?image.height:image.width)/1000)) as Box;
  const panels=new Map(layout.blocks.map(block=>[block.id,block]));
  layout.accessories=layout.accessories.filter(item=>{
    if(item.kind!=='light'||item.fixture!=='round-flush'||item.widthMm||item.heightMm||item.depthMm||item.depthQuote||
      layout.accessories.some(part=>part.parentId===item.id))return true;
    const owner=panels.get(item.parentId);
    if(!owner)return true;
    const lamp=pixels(item.bbox), body=pixels(owner.bbox), height=span(body,1);
    const topZone=body[1]+height*.10;
    if(lamp[3]>=body[1]-height*.025&&lamp[1]<topZone){
      const lanes=owner.faces.filter(face=>face.kind==='open').map(face=>pixels(face.bbox)).filter(open=>
        span(open,1)>=height*.24&&open[1]<topZone&&overlapX(open,lamp)>=span(lamp,0)*.78);
      if(lanes.length===1){
        const [open]=lanes,[left,right]=[open[0]+span(open,0)*.105,open[2]-span(open,0)*.105], middle=(left+right)/2;
        const circle=locateRoundFixture(item.bbox,image);
        // Preserve an actual measured rim. A loose marker may include the seam below its central area.
        const lowerFootprint=circle?pixels(circle)[3]:lamp[3]-span(lamp,1)*.25;
        const start=Math.max(8,Math.ceil(lowerFootprint+2),Math.ceil(body[1]+height*.01));
        const end=Math.min(topZone,body[1]+span(open,0)*.29,image.height-14);
        for(let y=start;y<=end;y++){
          if([[left,middle],[middle,right]].every(([a,b])=>{
            const edge=photoSeam(image,1,y,a,b);
            return edge.coverage>=.68&&edge.strength>=18&&changesMaterial(image,a,b,y);
          }))return false;
        }
      }
    }
    // A point annotation on an already measured linear light must have a separate circular rim.
    const sameLight=layout.accessories.some(strip=>strip.parentId===owner.id&&strip.kind==='light'&&strip.fixture!=='round-flush'&&
      strip.pocketId&&owner.pockets?.some(pocket=>pocket.id===strip.pocketId&&pocket.verifiedOpening)&&
      overlapX(strip.bbox,item.bbox)>=span(item.bbox,0)*.8&&Math.min(strip.bbox[3],item.bbox[3])>=Math.max(strip.bbox[1],item.bbox[1])&&
      span(strip.bbox,0)>=span(item.bbox,0)*3);
    return !sameLight||!!locateRoundFixture(item.bbox,image);
  });
}
