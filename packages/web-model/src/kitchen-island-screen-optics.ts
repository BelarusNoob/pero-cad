import type { GlassQuad } from './kitchen-glazing-optics.js';

type Raster={pixels:Uint8Array;width:number;height:number};
export type KitchenScreenReading={aspect:number;heightInGlazing:number;fromTall:number;widthInWorktop:number;heightInIsland?:number};

/** A freestanding light plane must show two vertical edges and sit on the visible worktop band. */
export function readIslandScreen({pixels,width,height}:Raster,glazing:GlassQuad,side:'left'|'right'):KitchenScreenReading|undefined {
  const [tl,tr,br,bl]=glazing,span=tr[0]-tl[0];
  if(span<100)return;
  const [edge,glassBottom]=side==='left'?bl:br;
  const rise=side==='left'?bl[1]-tl[1]:br[1]-tr[1];
  const forward=side==='left'?1:-1;
  const at=(u:number,y:number)=>{
    const x=Math.round(edge+forward*u),row=Math.round(y);
    return x>=0&&x<width&&row>=0&&row<height?pixels[row*width+x]:undefined;
  };
  const first=Math.ceil(glassBottom+rise*1.38),last=Math.min(height-8,Math.floor(glassBottom+rise*3.12));
  const matches:{left:number;right:number;top:number;bottom:number;score:number}[]=[];
  for(let left=-Math.round(span*.50);left<-span*.13;left+=2)for(let right=Math.round(span*.055);right<span*.32;right+=2){
    const w=right-left;
    if(w<span*.25||w>span*.58)continue;
    const runs:{a:number;b:number;score:number;count:number}[]=[];
    for(let y=first;y<=last;y+=2){
      const a=at(left+5,y),b=at(left-5,y),c=at(right-4,y),d=at(right+4,y);
      if(a===undefined||b===undefined||c===undefined||d===undefined||a-b<15||c-d<35)continue;
      const interior=[1,2,3,4,5].map(i=>at(left+w*i/6,y)??0);
      if(interior.filter(value=>value>=145).length<4||Math.max(...interior)-Math.min(...interior)>66)continue;
      const score=Math.min(a-b,54)+Math.min(c-d,97)*.37,previous=runs.at(-1);
      if(previous&&y-previous.b<=6){previous.b=y;previous.score+=score;previous.count++;}
      else runs.push({a:y,b:y,score,count:1});
    }
    for(const run of runs){
      if(run.b-run.a<rise*.55||run.b-run.a>rise*1.22||run.count*2<(run.b-run.a)*.77||
        run.a<glassBottom+rise*1.51||run.b<glassBottom+rise*2.25)continue;
      let bottom=run.b;
      for(let y=run.b+1;y<=Math.min(last,run.b+rise*.23);y++){
        if((at(left+5,y)??0)-(at(left-5,y)??0)<13)break;
        bottom=y;
      }
      const h=bottom-run.a+1;
      if(h<rise*.6||w/h<1.18||w/h>2.8)continue;
      const nearWorktop=Array.from({length:8},(_,i)=>at(left-8-i*2.5,bottom+3)??0);
      const inside=Array.from({length:8},(_,i)=>at(left+w*(i+1)/9,bottom+3)??0);
      if(nearWorktop.filter(value=>value>157).length<5||inside.filter(value=>value>156).length<6)continue;
      matches.push({left,right,top:run.a,bottom,score:run.score/run.count+Math.min(run.count,36)*.55});
    }
  }
  const best=matches.sort((a,b)=>b.score-a.score)[0];
  if(!best||matches.some(candidate=>candidate.score>best.score*.93&&Math.abs(candidate.left-best.left)>span*.10))return;
  const w=best.right-best.left;
  const horizontalRim=(y:number)=>Array.from({length:12},(_,i)=>{
    const x=best.left+w*(.10+.80*i/11),a=at(x,y-3),b=at(x,y+3),middle=at(x,y);
    return a===undefined||b===undefined||middle===undefined?0:Math.max(Math.min(a,b)-middle,(b-a)*.55);
  }).filter(value=>value>8).length;
  const topChoices=Array.from({length:8},(_,i)=>best.top-6+i).map(y=>({y,score:horizontalRim(y)}))
    .sort((a,b)=>b.score-a.score);
  const baseChoices=Array.from({length:13},(_,i)=>best.bottom-2+i).map(y=>({y,score:horizontalRim(y)}))
    .sort((a,b)=>b.score-a.score);
  const measuredTop=topChoices[0].score>=7?topChoices[0].y:best.top;
  const measuredBase=baseChoices[0].score>=7?baseChoices[0].y:best.bottom;
  const h=measuredBase-measuredTop+1;
  if(w/h<1.18||w/h>2.8)return;
  const legs:{start:number;end:number;count:number}[]=[];
  for(let x=Math.floor(best.left-span*.48);x<best.left-span*.05;x+=2)for(const direction of [-1,1]){
    const bands:{start:number;end:number;count:number}[]=[];
    for(let y=measuredBase+8;y<Math.min(height-6,measuredBase+rise*2.82);y+=2){
      const a=at(x-4,y),b=at(x+4,y);
      if(a===undefined||b===undefined||(b-a)*direction<23)continue;
      const previous=bands.at(-1);
      if(previous&&y-previous.end<=10){previous.end=y;previous.count++;}
      else bands.push({start:y,end:y,count:1});
    }
    legs.push(...bands.filter(band=>band.start<measuredBase+rise*.40&&band.end-band.start>rise*1.5&&
      band.count*2>(band.end-band.start)*.73));
  }
  const fascia=legs.sort((a,b)=>(b.end-b.start)-(a.end-a.start))[0];
  const heightInIsland=fascia?h/(fascia.end-fascia.start):undefined;
  // Use the worktop immediately beyond the screen to find its visible direction toward the tall bank.
  const limits={near:best.right,far:best.left};
  for(const [key,sign] of [['near',1],['far',-1]] as const){
    let gap=0;
    for(let off=4;off<span*.59;off+=3){
      const point=best[key==='near'?'right':'left']+sign*off;
      const band=[3,6,9,12].map(dy=>at(point,best.bottom+dy)??0);
      if(band.filter(value=>value>161).length>=2){limits[key]=point;gap=0;}
      else if(++gap>=5)break;
    }
  }
  const fromTall=(limits.near-(best.left+best.right)/2)/(limits.near-limits.far);
  const widthInWorktop=w/(limits.near-limits.far);
  if(widthInWorktop<.20||widthInWorktop>.72)return;
  return {aspect:w/h,heightInGlazing:h/rise,fromTall:Math.min(.71,Math.max(.29,fromTall)),widthInWorktop,
    ...(heightInIsland!==undefined&&heightInIsland>=.17&&heightInIsland<=.55&&{heightInIsland})};
}
