import type { DrawingFacadeEvidence } from './fast-drawing-facades.js';

type Box=[number,number,number,number];
type Axis=0|1;
type Border={color:number; pixels:number; axis:Axis};
const hex=(n:number)=>'#'+n.toString(16).padStart(6,'0');
const mid=(values:number[])=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
const luma=(rgb:number)=>.2126*((rgb>>16)&255)+.7152*((rgb>>8)&255)+.0722*(rgb&255);
const normal=(x:number)=>Math.round(x*10)/10;
export const drawingDoorTrim='component-cabinet-door-trim';

/** Read both independent colour bands in a filled elevation. A one-pixel outline is not cabinet stock. */
export function readFlatElevationTrim(data:Buffer,width:number,height:number,proof:DrawingFacadeEvidence,
  dimensions:{width:number;height:number},stockMm:number,fieldColors:readonly string[]) {
  const physical=(box:Box)=>box.map((n,i)=>Math.round(n*(i%2?height:width)/1000)) as Box;
  const body=physical(proof.bounds), leaves=proof.leaves.map(physical);
  const scale=[dimensions.width/(body[2]-body[0]),dimensions.height/(body[3]-body[1])];
  const paint=Math.min(...fieldColors.map(value=>luma(Number.parseInt(value.slice(1),16))));
  const pixel=(axis:Axis,x:number,y:number)=>{
    const [col,row]=axis===0?[x,y]:[y,x];
    return col>=0&&col<width&&row>=0&&row<height?data.readUIntBE(3*(row*width+col),3):undefined;
  };
  function band(box:Box,edge:number,outside:boolean):Border|undefined {
    const axis=(edge%2) as Axis, along=1-axis, near=edge<2;
    const start=box[edge]+(outside?(near?-1:0):(near?0:-1));
    const direction=(near?1:-1)*(outside?-1:1), runs:{color:number;pixels:number}[]=[];
    const limit=Math.max(4,Math.ceil(stockMm*1.7/scale[axis]));
    for(const offset of [.18,.28,.40,.53,.65,.74,.83]){
      const y=Math.round(box[along]+(box[along+2]-box[along])*offset);
      const color=pixel(axis,start,y);
      if(color===undefined||paint-luma(color)<48)continue;
      let pixels=1;
      while(pixels<=limit&&pixel(axis,start+direction*pixels,y)===color)pixels++;
      if(pixels<=limit)runs.push({color,pixels});
    }
    const common=[...new Set(runs.map(run=>run.color))]
      .map(color=>({color,lengths:runs.filter(run=>run.color===color).map(run=>run.pixels)}))
      .sort((a,b)=>b.lengths.length-a.lengths.length)[0];
    if(common?.lengths.length>=6&&Math.max(...common.lengths)-Math.min(...common.lengths)<=2)
      return {color:common.color,pixels:mid(common.lengths),axis};
  }
  const edges=[0,1,2,3], frame=edges.map(edge=>band(body,edge,false));
  if (!frame.every((item):item is Border=>!!item) || frame.some(item=>item.color!==frame[0].color))return;
  if(frame.some(item=>item.pixels<3||item.pixels*scale[item.axis]<stockMm*.67||item.pixels*scale[item.axis]>stockMm*1.33))return;
  const rims=leaves.map(leaf=>edges.map(edge=>band(leaf,edge,true)));
  if(!rims.every((sides):sides is Border[]=>sides.every((item):item is Border=>!!item)))return;
  const all=rims.flat(), color=all[0].color;
  if(color===frame[0].color||all.some(item=>item.color!==color||item.pixels<2||item.pixels*scale[item.axis]>=stockMm*.72))return;
  const widths=all.map(item=>item.pixels*scale[item.axis]), trim=mid(widths);
  if(widths.some(w=>Math.abs(w-trim)>Math.max(1,trim*.18)))return;
  const outer=leaves.map((field,i)=>field.map((at,edge)=>at+(edge<2?-1:1)*rims[i][edge].pixels) as Box);
  const bays=outer.map(leaf=>leaf[2]-leaf[0]);
  if(Math.max(...bays)>Math.min(...bays)*1.08)return;
  const margins=edges.map(edge=>{
    const far=edge<2?Math.min:Math.max;
    const sign=edge<2?1:-1;
    return (sign*(far(...outer.map(leaf=>leaf[edge]))-body[edge])-frame[edge].pixels)*scale[edge%2];
  });
  const openings=outer.slice(1).map((leaf,i)=>(leaf[0]-outer[i][2])*scale[0]);
  if(margins.some(g=>g< -Math.max(...scale)||g>stockMm*.6)||openings.some(g=>g<0||g>stockMm*1.3))return;
  return {frameColor:hex(frame[0].color),trimColor:hex(color),
    insetDoors:{frameGap:normal(Math.max(1.5,mid(margins))),meetingGap:normal(Math.max(4,openings.length?mid(openings):0)),
      trim:{width:normal(trim),materialId:drawingDoorTrim}}};
}
