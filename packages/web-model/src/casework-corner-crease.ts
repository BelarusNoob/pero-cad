import sharp from 'sharp';

type Point = [number,number];
type Box = readonly [number,number,number,number];
type Raster = { data:Buffer; width:number; height:number };
type Side = 'left'|'right';
const median = (values:number[]) => [...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];

/* A shaded strip alone could be a curved cheek, a door gap or an edge of a machined belt.
 * Require a single narrow crease through the cheek AND two different straight top edges
 * that actually meet there. An invisible return has no measurable result. */
function squareJunction(raster:Raster, box:Box, quad:Point[], side:Side) {
  const sign=side==='left'?1:-1, near=side==='left'?0:1, far=1-near;
  const [u0, y0]=quad[near], bottom=quad[3-near], width=Math.abs(quad[far][0]-u0), height=bottom[1]-y0;
  const sideWidth=sign*(u0-box[side==='left'?0:2]);
  if(width<80 || height<35 || sideWidth<Math.max(14,width*.075) || sideWidth>width*.85 || Math.abs(bottom[0]-u0)>height*.18) return false;
  const intensity=(x:number,y:number)=>raster.data[Math.round(y)*raster.width+Math.round(x)];
  const tilt=(bottom[0]-u0)/height;
  const topSlope=(quad[far][1]-y0)/(quad[far][0]-u0);
  const lo=Math.max(5,Math.floor(u0-width*.105)), hi=Math.min(raster.width-6,Math.ceil(u0+width*.105));
  const ys=Array.from({length:23},(_,i)=>y0+height*(.19+i*.027));
  if(ys[0]<4 || ys.at(-1)!>raster.height-4)return false;
  const candidates:{x:number;contrast:number}[]=[];
  for(let x=lo;x<=hi;x++){
    if(x+Math.min(0,tilt*height)<5 || x+Math.max(0,tilt*height)>raster.width-6)continue;
    const samples=Array.from({length:9},(_,j)=>median(ys.map(y=>intensity(x+(y-y0)*tilt+j-4,y))));
    const jumps=samples.slice(1).map((v,i)=>v-samples[i]);
    const edge=jumps[4],variation=jumps.reduce((sum,v)=>sum+Math.abs(v),0);
    if(Math.abs(edge)<6 || Math.abs(edge)<variation*.54)continue;
    const supported=ys.filter(y=>{const at=x+(y-y0)*tilt;return Math.sign(edge)*(intensity(at+1,y)-intensity(at,y))>=4;});
    if(supported.length<ys.length*.73)continue;
    candidates.push({x:x+.5,contrast:Math.abs(edge)});
  }
  // Support is measured on both halves of each edge and close to the claimed intersection.
  function straight(x0:number,y0:number,slope:number,nearX:number,farX:number) {
    const sample=Array.from({length:19},(_,i)=>{const x=x0+nearX+(farX-nearX)*i/18,y=y0+slope*(x-x0);
      if(x<2||x>raster.width-3||y<3||y>raster.height-4)return 0;
      return (intensity(x,y-2)+intensity(x,y-1)-intensity(x,y+1)-intensity(x,y+2))*.5;});
    const direction=Math.sign(median(sample)),support=sample.map(v=>direction*v);
    return support.filter(v=>v>5).length>=16 && median(support)>8 && support.slice(0,5).filter(v=>v>5).length>=3;
  }
  for(const {x} of candidates.sort((a,b)=>b.contrast-a.contrast)){
    const extent=sign*(x-box[side==='left'?0:2]), guide=y0+topSlope*(x-u0);
    if(extent<16)continue;
    const allowance=Math.max(3,Math.min(6,width*.017));
    for(let jointX=x-allowance;jointX<=x+allowance;jointX+=1){
      for(let y=guide-height*.17;y<=guide+height*.095;y+=.75){
        const front=[-.036,-.018,0,.018,.036].some(delta=>
          straight(jointX,y,topSlope+delta,sign*5,sign*width*.77));
        if(!front)continue;
        for(let slope=-.82;slope<=.82;slope+=.036) {
          if(Math.abs(slope-topSlope)<.18)continue;
          if(straight(jointX,y,slope,-sign*4,-sign*extent*.83))return true;
        }
      }
    }
  }
  return false;
}

/** Read the exposed side returns from the same original that supplies the measured facade plane. */
export async function squareProfiledReturns(image:Buffer,normalizedBody:Box,facade:Point[],size:{width:number;height:number}):Promise<Side[]>{
  const {data,info}=await sharp(image,{limitInputPixels:40_000_000}).rotate()
    .resize({width:1280,height:1280,fit:'inside',withoutEnlargement:true}).greyscale().raw().toBuffer({resolveWithObject:true});
  if(info.channels!==1)return [];
  const scale=[info.width/size.width,info.height/size.height];
  const corners=facade.map(([x,y]):Point=>[x*scale[0],y*scale[1]]);
  const [l,t,r,b]=normalizedBody;
  const body:Box=[l*info.width/1000,t*info.height/1000,r*info.width/1000,b*info.height/1000];
  return (['left','right'] as const).filter(side=>squareJunction({data,width:info.width,height:info.height},body,corners,side));
}
