import type { TopologyBox, TopologyRaster } from './fast-appearance-topology.js';

type Box = TopologyBox;
const w = (box: Box) => box[2] - box[0];
const px = (box: Box, p: TopologyRaster) => box.map((v,i)=>Math.round(v*(i%2?p.height:p.width)/1000)) as Box;
const normalized = (box: Box, p: TopologyRaster) => box.map((v,i)=>Math.min(1000,Math.max(0,Math.round(v*1000/(i%2?p.height:p.width))))) as Box;
const light = (p: TopologyRaster, x: number, y: number) => {
  const at = (y*p.width+x)*3;
  return (p.data[at]+p.data[at+1]+p.data[at+2])/3;
};

/** Read a shared joint and the bright face and shadow of a separate projecting pull on each side. */
export function pairedDoorProjection(left: Box, right: Box, p: TopologyRaster) {
  const a=px(left,p),b=px(right,p),wide=Math.min(w(a),w(b));
  const top=Math.max(a[1],b[1]),bottom=Math.min(a[3],b[3]),span=bottom-top;
  if(wide<40||span<Math.max(130,wide*2.1)||Math.abs(a[2]-b[0])>wide*.065||Math.abs(a[3]-b[3])>span*.045)return;
  const guess=Math.round((a[2]+b[0])/2), search=Math.max(3,Math.round(wide*.035));
  const registration=Math.max(search+3,Math.round(wide*.058));
  const strip=(x:number,y:number)=>light(p,x,y)-(light(p,x-search-8,y)+light(p,x+search+8,y))/2;
  const refRows=Array.from({length:12},(_,j)=>Math.round(top+span*(.20+j*.013)));
  let seam=guess,low=Infinity;
  for(let x=guess-registration;x<=guess+registration;x++){
    if(x-search-14<0||x+search+14>=p.width)continue;
    const mean=refRows.reduce((n,y)=>n+light(p,x,y),0)/refRows.length;
    if(mean<low){low=mean;seam=x;}
  }
  if(!Number.isFinite(low))return;
  const reach=Math.max(6,Math.min(18,Math.round(wide*.085)));
  if(seam-reach-10<0||seam+reach+10>=p.width)return;
  const sides=[Array.from({length:reach-1},(_,j)=>seam-2-j),Array.from({length:reach-1},(_,j)=>seam+2+j)];
  const baselines=sides.map(xs=>xs.map(x=>refRows.reduce((n,y)=>n+strip(x,y),0)/refRows.length));
  const step=Math.max(2,Math.floor(span/112));
  const rows:{y:number;both:boolean;ends:number[]}[]=[];
  for(let y=Math.ceil(top+span*.32);y<=bottom-Math.max(3,span*.015);y+=step){
    const marks=sides.map((xs,k)=>{
      const edge=xs.map((x,j)=>({x,strength:Math.abs(strip(x,y)-baselines[k][j])}));
      const peak=Math.max(...edge.map(mark=>mark.strength));
      return edge.filter(mark=>mark.strength>=Math.max(18,peak*.53));
    });
    rows.push({y,both:marks.every(group=>group.length>0),ends:marks.map((group,k)=>group.length?(k?Math.max(...group.map(v=>v.x)):Math.min(...group.map(v=>v.x))):seam)});
  }
  const smooth=rows.map((row,j)=>rows.slice(Math.max(0,j-2),j+3).filter(r=>r.both).length>=3?row:undefined);
  let start=-1;
  for(let j=smooth.length-1;j>=0;j--){
    if(!smooth[j])continue;
    if(start<0&&bottom-rows[j].y>span*.075)break;
    if(start>=0&&rows[start].y-rows[j].y>span*.045)break;
    start=j;
  }
  if(start<0||bottom-rows[start].y<span*.23||bottom-rows[start].y>span*.67)return;
  const run=rows.slice(start).filter(row=>row.both);
  const raised = [-1,1].map(sign=>{
    const xs=Array.from({length:reach},(_,i)=>seam+sign*(i+1));
    const backdrop=(y:number)=>Array.from({length:6},(_,i)=>light(p,seam+sign*(reach+5+i),y)).reduce((a,b)=>a+b,0)/6;
    const before=xs.map(x=>refRows.reduce((n,y)=>n+light(p,x,y)-backdrop(y),0)/refRows.length);
    return run.filter(({y})=>{
      const base=backdrop(y), tones=xs.map((x,i)=>({x,tone:light(p,x,y)-base,change:light(p,x,y)-base-before[i]}));
      return tones.some(face=>face.tone>=10&&face.change>=10&&tones.some(shadow=>
        shadow.tone<=-9&&shadow.change<=-10&&Math.abs(face.x-shadow.x)<=Math.max(4,reach*.8)));
    }).length;
  });
  if(run.length<8||raised.some(value=>value<run.length*.57))return;
  const extent=(k:number)=>run.map(row=>row.ends[k]).sort((x,y)=>x-y)[Math.floor(run.length/2)];
  const contrast=(x:number,y:number)=>(light(p,x+1,y)+light(p,x+2,y)-light(p,x-1,y)-light(p,x-2,y))/2;
  const profileWidths=sides.map((xs,k)=>{
    const candidates=xs.filter(x=>Math.abs(x-seam)>=3).map(x=>{
      const reference=refRows.reduce((n,y)=>n+contrast(x,y),0)/refRows.length;
      const deltas=run.map(row=>Math.abs(contrast(x,row.y)-reference)).sort((a,b)=>a-b);
      return {x,clarity:deltas[Math.floor(deltas.length/2)]};
    }).sort((a,b)=>b.clarity-a.clarity);
    const outer=candidates.find(edge=>edge.clarity>=14);
    return outer?Math.abs(outer.x-seam):Math.abs(extent(k)-seam);
  });
  const profileWidth=Math.max(3,Math.round((profileWidths[0]+profileWidths[1])/2));
  const topY=rows[start].y;

  const joint = refRows.filter(y=>{
    const stripe = Math.min(light(p,seam-1,y),light(p,seam,y),light(p,seam+1,y));
    return light(p,seam-search-4,y)-stripe>=12 && light(p,seam+search+4,y)-stripe>=12;
  }).length >= refRows.length*.70;
  const pulls: [Box, Box] = [
    normalized([a[2]-profileWidth,topY,a[2],bottom-2],p),
    normalized([b[0],topY,b[0]+profileWidth,bottom-2],p),
  ];
  return { pulls, joint };
}
