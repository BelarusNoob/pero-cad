import sharp from 'sharp';

type Point=[number,number];
type Edge={x:number;slope:number;strength:number;};
type Tyre={cx:number;cy:number;rx:number;ry:number;strength:number;};
const median=(xs:number[])=>xs.sort((a,b)=>a-b)[Math.floor(xs.length/2)];

/** Separate the closed face and the rollers on its foreground side. Values are projection estimates. */
export async function readPhotoCasterPlacement(bytes:Buffer,frame:readonly Point[], body:{width:number;height:number;depth:number},
  bottomRatio:number, outerRightPx:number, gripCenters:readonly Point[]=[]) {
  const {data,info}=await sharp(bytes,{limitInputPixels:40_000_000}).rotate().greyscale().raw().toBuffer({resolveWithObject:true});
  const [a,b,c,d]=frame;
  const xLeft=(a[0]+d[0])/2,xRight=(b[0]+c[0])/2, width=xRight-xLeft;
  const top=(a[1]+b[1])/2, translated=(c[1]+d[1])/2, bottom=top+(translated-top)*bottomRatio;
  const height=bottom-top, mid=(top+bottom)/2;
  if(width<60||height<180||height>1400||d[1]>info.height)return;
  const at=(x:number,y:number)=>data[Math.round(y)*info.width+Math.round(x)];
  function side(estimated:number) {
    const result:Edge[]=[];
    const step=Math.max(2,Math.floor(height/71)), gap=Math.max(2,Math.round(height*.005));
    for(let x=Math.max(7,Math.floor(estimated-width*.32));x<=Math.min(info.width-8,estimated+width*.32);x++){
      for(let slope=-.17;slope<=.17;slope+=.009){
        const differences:number[]=[];
        for(let y=Math.ceil(top+height*.18);y<bottom-height*.15;y+=step){
          const rim=x+slope*(y-mid);
          if(rim<gap+3||rim>=info.width-gap-3)continue;
          differences.push((at(rim+gap,y)+at(rim+gap+2,y)-at(rim-gap,y)-at(rim-gap-2,y))/2);
        }
        if(differences.length<18)continue;
        const center=median(differences), coherent=differences.filter(value=>Math.sign(center)*value>=6).length/differences.length;
        const strength=Math.abs(center)*coherent;
        if(coherent>=.73&&strength>=16)result.push({x,slope,strength});
      }
    }
    const distinct:Edge[]=[];
    for(const edge of result.sort((a,b)=>b.strength-a.strength))if(distinct.length<14&&distinct.every(other=>Math.abs(other.x-edge.x)>5||
      Math.abs(other.slope-edge.slope)>.045))distinct.push(edge);
    return distinct;
  }
  const atY=(edge:Edge,y:number)=>edge.x+edge.slope*(y-mid);
  const rightEdges=side(xRight);
  const fronts=side(xLeft).flatMap(left=>rightEdges.filter(right=>right.x-left.x>=width*.55&&right.x-left.x<=width*1.18&&
    Math.abs(left.slope-right.slope)<=.085).flatMap(right=>{
    const offsets=gripCenters.map(([x,y])=>Math.abs(x-(atY(left,y)+atY(right,y))/2)/(atY(right,y)-atY(left,y)));
    const medianOffset=offsets.length?median([...offsets]):0;
    return medianOffset<=.15&&offsets.every(offset=>offset<.30)?[{left,right,score:(left.strength+right.strength)/(1+medianOffset*3)}]:[];
  }));
  const front=fronts.sort((a,b)=>b.score-a.score)[0];
  if(!front)return;
  const {left,right}=front;
  const frontWidth=atY(right,bottom)-atY(left,bottom);
  const angles=Array.from({length:15},(_,i)=>{const angle=(.12+.76*i/14)*Math.PI;return [Math.cos(angle),Math.sin(angle)];});
  const tyres:Tyre[]=[];
  const delta=Math.max(2,Math.floor(height*.0035));
  for(let x=Math.max(10,Math.floor(atY(left,bottom)-frontWidth*.31));x<Math.min(info.width-10,atY(right,bottom)+frontWidth*.45);x+=2){
    for(let y=Math.max(10,Math.floor(bottom+height*.024));y<Math.min(info.height-10,bottom+height*.14);y+=2){
      for(let r=Math.max(8,Math.floor(height*.032));r<=height*.057;r+=2){
        if(y+r+delta*2>=info.height||x-r*1.3-delta*2<=0||x+r*1.3+delta*2>=info.width)continue;
        for(const scale of [.85,1.05,1.25]){
          let score=0, valid=0;
          for(const [c,s] of angles){
            const dark=(at(x+c*(r-delta)*scale,y+s*(r-delta))+at(x+c*(r-delta*2)*scale,y+s*(r-delta*2)))/2;
            const light=(at(x+c*(r+delta)*scale,y+s*(r+delta))+at(x+c*(r+delta*2)*scale,y+s*(r+delta*2)))/2;
            if(dark<90&&light-dark>23){score+=Math.min(light-dark,110);valid++;}
          }
          if(valid>=11)tyres.push({cx:x,cy:y,rx:r*scale,ry:r,strength:score/angles.length});
        }
      }
    }
  }
  const candidates:Tyre[]=[];
  for(const tyre of tyres.sort((x,y)=>y.strength-x.strength))if(candidates.length<16&&candidates.every(other=>
    Math.abs(other.cx-tyre.cx)>Math.min(other.rx,tyre.rx)*.56||Math.abs(other.cy-tyre.cy)>Math.min(other.ry,tyre.ry)*.50))candidates.push(tyre);
  let selected:{left:Tyre;right:Tyre;strength:number}|undefined;
  for(const x of candidates)for(const y of candidates){
    const span=y.cx-x.cx;
    if(span<frontWidth*.43||span>frontWidth*1.12||Math.max(x.ry,y.ry)>Math.min(x.ry,y.ry)*1.48||Math.abs(y.cy-x.cy)>height*.11||
      Math.abs(y.cy+y.ry-x.cy-x.ry)<height*.017)continue;
    const strength=x.strength+y.strength;
    if(!selected||strength>selected.strength)selected={left:x,right:y,strength};
  }
  if(!selected)return;
  const wheels=[selected.left,selected.right];
  const frontScale=frontWidth/body.width, lateral=(body.width-(selected.right.cx-selected.left.cx)/frontScale)/2;
  const depthScale=(outerRightPx-atY(right,bottom))/body.depth;
  const shift=wheels.reduce((sum,wheel)=>sum+wheel.cx-(atY(left,wheel.cy)+atY(right,wheel.cy))/2,0)/2;
  if(depthScale<.10||lateral<body.width*.025||lateral>body.width*.29)return;
  const axleDepth=shift/depthScale;
  const diameter=2*median(wheels.map(wheel=>wheel.ry))*body.height/height;
  if(axleDepth< -diameter*.36||axleDepth>body.depth*.26||diameter<18||diameter>160)return;
  return { wheels:wheels.map(({cx,cy,rx,ry})=>({cx,cy,rx,ry})),
    sideInsetMm:Math.round(lateral),frontAxleMm:Math.round(axleDepth),diameterMm:Math.round(diameter),
    faceBottomPx:[[atY(left,bottom),bottom],[atY(right,bottom),bottom]] as [Point,Point] };
}
