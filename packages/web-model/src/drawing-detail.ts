import sharp from 'sharp';
import type { WebTurnInput } from './planner.js';

export type DrawingProfile = { aspect:number; steps:{ from:number; to:number; height:number }[] };

/** Long returns at both ends distinguish a panel boundary from a dimension line with ticks. */
function elevation(pixels: Buffer, width: number, height: number, left: number, right: number): DrawingProfile | undefined {
  const lines: {x1:number;x2:number;y:number}[]=[];
  const verticals = new Map<number,{top:number;bottom:number}[]>();
  const support = (x: number, y: number) => {
    for (let c=Math.max(left,x-2); c<=Math.min(right,x+2); c++) {
      let column=verticals.get(c);
      if (!column) {
        column=[];
        let first=-1, last=-1;
        for (let row=0; row<=height+1; row++) {
          if (row<height && pixels[row*width+c]<170) { if (first<0) first=row; last=row; }
          else if (first>=0 && row-last>1) {
            if (last-first>=Math.max(10,height*.022)) column.push({top:first,bottom:last});
            first=-1;
          }
        }
        verticals.set(c,column);
      }
      if (column.some(run => run.top-2<=y && run.bottom+2>=y)) return true;
    }
    return false;
  };
  for (let y=0; y<height; y++) {
    let first=-1, last=-1;
    for (let x=left; x<=right+2; x++) {
      if (x<=right && pixels[y*width+x]<170) { if (first<0) first=x; last=x; }
      else if (first>=0 && x-last>1) {
        if (last-first>=(right-left)*.1 && support(first,y) && support(last,y)) lines.push({x1:first,x2:last,y});
        first=-1;
      }
    }
  }
  const base=lines.filter(line => line.x2-line.x1 >= (right-left)*.62).at(-1);
  if (!base) return;
  const boxWidth=base.x2-base.x1;
  const surface=lines.filter(line => line.y<=base.y-height*.03 && line.x1>=base.x1-7 && line.x2<=base.x2+7);
  if (!surface.length) return;
  const boxHeight=base.y-Math.min(...surface.map(line=>line.y));
  if (boxHeight<height*.18) return;
  const steps: DrawingProfile['steps']=[];
  for (let x=base.x1; x<base.x2; x++) {
    const top=surface.find(line=>line.x1<=x+1 && line.x2>=x-1);
    if (!top) return;
    const h=(base.y-top.y)/boxHeight, previous=steps.at(-1);
    if (previous && Math.abs(previous.height-h) < .015) previous.to=(x+1-base.x1)/boxWidth;
    else steps.push({from:(x-base.x1)/boxWidth,to:(x+1-base.x1)/boxWidth,height:h});
  }
  if (steps.some(step=>step.to-step.from<.025 || step.height<.05)) return;
  return {aspect:boxWidth/boxHeight,steps};
}

/** Enlarge separated elevations on a white CAD sheet while keeping the original arrangement visible. */
export async function drawingDetail(image: WebTurnInput['images'][number]): Promise<{url:string;profiles:DrawingProfile[]} | undefined> {
  if (image.byteLength !== undefined && image.byteLength < 48) return;
  try {
    const bytes = Buffer.from(image.data, 'base64');
    const original = sharp(bytes, {limitInputPixels:40_000_000}).rotate().flatten({background:'white'});
    const { data, info } = await original.clone().resize({width:1600, height:1500, fit:'inside', withoutEnlargement:true})
      .removeAlpha().greyscale().raw().toBuffer({resolveWithObject:true});
    if (info.width < 320 || info.height < 140) return;
    const columns = new Uint32Array(info.width);
    let ink = 0, white = 0;
    for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
      const pixel = data[y * info.width + x];
      if (pixel > 245) white++;
      if (pixel < 195) { columns[x]++; ink++; }
    }
    if (white < data.length * .82 || ink < data.length * .003) return;
    const gap = Math.max(35, info.width * .075);
    const groups: { left:number; right:number }[] = [];
    let left = -1, right = -1;
    for (let x=0; x<columns.length; x++) {
      if (columns[x] < 2) continue;
      if (left === -1 || x-right >= gap) {
        if (left >= 0) groups.push({left,right});
        left=x;
      }
      right=x;
    }
    if (left >= 0) groups.push({left,right});
    // Sheets with many small tables or legends are better read at their original resolution.
    if (groups.length < 2 || groups.some(g => g.right-g.left < info.width*.15)) return;
    const normalized = await original.png().toBuffer({resolveWithObject:true});
    const ratio = normalized.info.width/info.width;
    const overview = await sharp(normalized.data).resize({width:1200,height:900,fit:'inside'}).png().toBuffer({resolveWithObject:true});
    const views = [overview];
    for (const group of groups) {
      const start = Math.max(0,Math.floor((group.left-6)*ratio));
      const end = Math.min(normalized.info.width,Math.ceil((group.right+7)*ratio));
      views.push(await sharp(normalized.data).extract({left:start,top:0,width:end-start,height:normalized.info.height})
        .resize({width:1100,height:1220,fit:'inside'}).sharpen({sigma:.65}).png().toBuffer({resolveWithObject:true}));
    }
    let height=0;
    const tiles=views.map(view => {
      const frame={input:view.data,left:Math.floor((1200-view.info.width)/2),top:height};
      height+=view.info.height+18;
      return frame;
    });
    const sheet=await sharp({create:{width:1200,height,channels:3,background:'white'}}).composite(tiles).png().toBuffer();
    const profiles=groups.map(group=>elevation(data,info.width,info.height,group.left,group.right));
    return { url:'data:image/png;base64,'+sheet.toString('base64'),
      profiles:profiles.every(profile=>profile!==undefined) ? profiles : [] };
  } catch { return; }
}
