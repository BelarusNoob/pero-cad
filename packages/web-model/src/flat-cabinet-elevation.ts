import sharp from 'sharp';
import type { FastPerception } from './fast-perception.js';
import type { FastSources } from './fast-sources.js';
import { explicitEnvelope } from './dimensions.js';
import { compileFastCasework } from './fast-casework.js';
import { readDrawingFacadeEvidence, verifyDrawingFacades } from './fast-drawing-facades.js';
import { compileScene } from './scene.js';
import { editExisting } from './edit-plan.js';
import { material, materialOptions, webSpecSchema } from './spec.js';
import { parseProviderJson } from './provider-json.js';
import { imageContent } from './reference-context.js';
import { requestsSharedInterior } from './interior-observations.js';
import { readFlatElevationTrim } from './flat-elevation-trim.js';
import { insetDoorFit } from './inset-doors.js';
import { storageOrder } from './storage-order.js';
import type { StepContext } from './model-steps.js';
import type { WebTurnInput,WebTurnResult } from './planner.js';

type Box=[number,number,number,number];
const hex=(rgb:number[])=>'#'+rgb.map(n=>n.toString(16).padStart(2,'0')).join('');
function feature(data:Buffer,width:number,height:number,box:Box) {
  const xy=(b:Box)=>b.map((v,i)=>Math.round(v*(i%2?height:width)/1000)) as Box;
  const [left,top,right,bottom]=xy(box);
  const dx=Math.max(2,Math.floor((right-left)*.035)),dy=Math.max(2,Math.floor((bottom-top)*.03));
  const palette=new Map<number,number>();let n=0;
  for(let y=top+dy;y<bottom-dy;y+=2)for(let x=left+dx;x<right-dx;x+=2){
    const i=(y*width+x)*3,k=data.readUIntBE(i,3);palette.set(k,(palette.get(k)??0)+1);n++;
  }
  const [dominant]=[...palette.entries()].sort((a,b)=>b[1]-a[1]);
  if(!dominant || dominant[1]<n*.8)return;
  const rgb=[(dominant[0]>>16)&255,(dominant[0]>>8)&255,dominant[0]&255];
  const grip:Box=[width,height,0,0];let dark=0, sum=[0,0,0];
  for(let y=top+dy;y<bottom-dy;y++)for(let x=left+dx;x<right-dx;x++){
    const i=(y*width+x)*3;
    if(rgb.reduce((a,c,j)=>a+c-data[i+j],0)<130)continue;
    dark++;for(let j=0;j<3;j++)sum[j]+=data[i+j];
    grip[0]=Math.min(grip[0],x);grip[1]=Math.min(grip[1],y);grip[2]=Math.max(grip[2],x+1);grip[3]=Math.max(grip[3],y+1);
  }
  if(!dark)return {color:hex(rgb)};
  const gw=grip[2]-grip[0],gh=grip[3]-grip[1];
  if(gw<=0||gh<=0||dark<gw*gh*.58||gw>(right-left)*.55||gh>(bottom-top)*.55)return;
  return {color:hex(rgb),pullColor:hex(sum.map(c=>Math.round(c/dark))),pull:grip.map((v,i)=>Math.round(v*1000/(i%2?height:width))) as Box};
}

/** Read a flat-filled single cabinet elevation only when the design brief defines the inside of the box. */
export async function flatCabinetElevation(input:WebTurnInput,sources:FastSources,ctx:StepContext):Promise<WebTurnResult|undefined>{
  const brief=input.text;
  if(input.current || input.images.length!==1 || !/распашн/iu.test(brief) || !/эскиз|черт[её]ж/iu.test(brief) ||
    !(requestsSharedInterior(brief)||/внутри\s+(?:одна|1)\s+полка/iu.test(brief)) || /фрез|радиус|стекл|зеркал|витрин|ниша|столешниц[ау]\s+из/iu.test(brief))return;
  const dims=explicitEnvelope(brief);if(!dims.width||!dims.height||!dims.depth)return;
  const proof=await readDrawingFacadeEvidence(input,{...sources,roles:['layout']},brief);
  if(!proof || !proof.leaves.length)return;
  const pic=input.images[0], pixels=await sharp(Buffer.from(pic.data,'base64')).rotate().removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
  const shapes=proof.leaves.map(b=>feature(pixels.data,pixels.info.width,pixels.info.height,b));
  if(shapes.some(s=>!s))return;
  const schemaCall='furniture_read_facade_elevation';
  const decode=(str?:string|null)=>{try{
    const a=parseProviderJson(str);
    if(a&&typeof a==='object'&&'leaves' in a&&'handles' in a)return {leaves:Number(a.leaves),handles:Number(a.handles)};
  }catch{return;}};
  const valid=(s?:string|null)=>{const v=decode(s);return !!v&&Number.isSafeInteger(v.leaves)&&v.leaves>0&&Number.isSafeInteger(v.handles)&&v.handles>=0;};
  const answer=await ctx.call({session:ctx.session,deadline:ctx.deadline,tools:[],jsonObject:true,
    outputValidator:{operation:schemaCall,validate:m=>valid(m.content)},messages:[
      {role:'system',content:'Осмотри лицевой эскиз мебели. Сосчитай независимые распашные полотна и видимые тёмные ручки. Верни только объект {"leaves":целое число,"handles":целое число}.'},
      {role:'user',content:[{type:'text',text:brief},imageContent(pic)]}
    ]},'reference','split');
  const visual=decode(answer.content);
  if(visual?.leaves!==shapes.length||visual.handles!==shapes.filter(s=>s?.pull).length)return;
  const rgb=(hexColor:string)=>[1,3,5].map(i=>Number.parseInt(hexColor.slice(i,i+2),16));
  const distance=(a:string,b:string)=>rgb(a).reduce((sum,v,i)=>sum+(v-rgb(b)[i])**2,0);
  const stock=materialOptions().filter(m=>m.kind==='front'&&!m.texture)
    .sort((a,b)=>distance(a.color,shapes[0]!.color)-distance(b.color,shapes[0]!.color))[0];
  if(!stock)return;
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'drawing'}],blocks:[{id:'cabinet',name:'Шкаф',kind:'cabinet',bbox:proof.bounds,
    dimensions:{widthMm:dims.width,heightMm:dims.height,depthMm:dims.depth},faces:proof.leaves.map((bbox,i)=>({kind:'door',bbox,
      finish:stock.id,...(shapes[i]!.pull&&{pull:{kind:'bar',form:'projecting',bbox:shapes[i]!.pull}})}))}],accessories:[]};
  if(/внутри\s+(?:одна|1)\s+(?:(?:общая|горизонтальная)\s+)*полка/iu.test(brief))layout.inventory={shelves:1};
  const source={layout,brief,requestText:brief,views:sources.views,notes:sources.notes,depthDatum:'closed-panels' as const};
  const built=compileFastCasework(source),initial=compileScene(built.spec);
  const stocked=initial.panels.find(p=>p.role==='side-l'),back=initial.panels.find(p=>p.role==='back');
  if(!stocked||!back)return;
  const width=dims.width, height=dims.height, count=shapes.length, stockMm=stocked.max[0]-stocked.min[0];
  const observed=readFlatElevationTrim(pixels.data,pixels.info.width,pixels.info.height,proof,{width,height},stockMm,
    shapes.map(shape=>shape!.color));
  const insetDoors=observed?.insetDoors;
  const leafFits=insetDoors&&insetDoorFit({width,height,plinth:0,doors:count},stockMm,material(stock.id).thickness,insetDoors);
  const declaredBoard=storageOrder(brief,sources.notes).boardMaterial;
  const graph=!!observed&&!declaredBoard&&stockMm===16;
  const boardMaterial=graph?'board-graphite-16-sketch':stocked.materialId;
  const [left,top,right,bottom]=proof.bounds, scaleX=dims.width/(right-left), scaleY=dims.height/(bottom-top);
  const leafWidth=dims.width/shapes.length;
  const pulls=shapes.flatMap((s,i)=>{if(!s?.pull)return [];const grip=s.pull;
    // Work in the common cabinet datum. Different frame or reveal widths must not stretch the grip within its leaf.
    const worldX=((grip[0]+grip[2])/2-left)*scaleX, worldY=(bottom-(grip[1]+grip[3])/2)*scaleY;
    const opening=leafFits?.[i]??{left:i*leafWidth+2,right:(i+1)*leafWidth-2,bottom:2,top:height-2};
    const rim=insetDoors?.trim.width??0;
    return [{x:(worldX-opening.left-rim)/(opening.right-opening.left-2*rim),y:(worldY-opening.bottom-rim)/(opening.top-opening.bottom-2*rim),
      w:(grip[2]-grip[0])*scaleX,h:(grip[3]-grip[1])*scaleY}];});
  if(pulls.length && pulls.length!==shapes.length)return;
  const nominal=pulls[0],vertical=nominal&&nominal.h>=nominal.w;
  const length=nominal&&Math.max(nominal.w,nominal.h),section=nominal&&Math.max(4,Math.min(22,nominal.w,nominal.h));
  const standard=webSpecSchema.parse({version:1,name:'Шкаф по эскизу',modules:[{
    id:'cabinet',name:'Шкаф',width:dims.width,height:dims.height,depth:dims.depth,boardMaterial,
    frontMaterial:stock.id,backMaterial:back.materialId,doors:shapes.length,drawers:0,
    shelves:initial.panels.filter(p=>p.role==='shelf').length,partitions:0,
    ...(insetDoors&&{insetDoors}), ...(graph&&{edgeMaterial:'edge-graphite-sketch'}),
    ...(nominal&&{hingeSides:pulls.map(p=>p.x<.5?'right':'left'),doorPullPositions:pulls.map(p=>[p.x,p.y]),
      frontHandle:{length,centers:Math.max(3,length-Math.max(9,section*1.2)),projection:Math.max(22,section+3),
        barDiameter:section,barDepth:Math.min(6,section),postDiameter:Math.min(8,section),screwDiameter:3,
        orientation:vertical?'vertical':'horizontal',section:'rectangular',materialId:'metal-aluminum-graphite'}}),
  }],panels:[],assumptions:[
    ...(nominal?['Вылет ручек принят для эскиза по типу скобы.']:[]),
    ...(insetDoors?['Видимая обвязка выполнена вкладными дверцами с отдельным контурным кантом. Способ изготовления канта принят для эскиза.']:[]),
  ]});
  const scene=compileScene(standard);
  verifyDrawingFacades(scene,proof,brief);
  const fronts=scene.panels.filter(p=>p.role==='front').sort((a,b)=>a.min[0]-b.min[0]);
  const paint=(id:string,color:string)=>({action:'setAppearance' as const,target:{kind:'part' as const,id},params:{color}});
  const operations=fronts.map((part,i)=>paint(part.id,shapes[i]!.color));
  if(observed){
    const sampled=scene.panels.filter(part=>part.role==='front-trim'||!declaredBoard&&['side-l','side-r','top','bottom'].includes(part.role));
    for(const part of sampled){
      const color=part.role==='front-trim'?observed.trimColor:observed.frameColor;
      if(material(part.materialId).color!==color)operations.push(paint(part.id,color));
    }
  }
  const spec=editExisting(standard,{operations}).spec;
  return {kind:'propose',execution:'fast-casework',caseworkSource:source,spec,text:'Шкаф '+[dims.width,dims.height,dims.depth].join(' × ')+
    ' мм. Распашных створок — '+fronts.length+', внутренних полок — '+scene.panels.filter(p=>p.role==='shelf').length+'.'};
}
