import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { WebTurnInput } from './planner.js';

type Image = WebTurnInput['images'][number];
type Fingerprint = {width:number;height:number;grey:Buffer};
export type CasterSource = { image:Image;index:number;current:boolean;hash:string;fingerprint?:Fingerprint };
export type CasterViewGroup = { members:CasterSource[];preferred:CasterSource };
const resolution = 128;

async function identify(bytes:Buffer):Promise<Fingerprint|undefined> {
  try {
    const original=sharp(bytes,{limitInputPixels:40_000_000});
    const meta=await original.metadata();
    const {width,height}=meta.autoOrient??meta;
    if(!width||!height)return;
    const grey=await original.rotate().resize(resolution,resolution,{fit:'fill'}).greyscale().raw().toBuffer();
    return {width,height,grey};
  } catch { return undefined; }
}

function sameExposure(a:CasterSource,b:CasterSource) {
  if(a.hash===b.hash)return true;
  const x=a.fingerprint,y=b.fingerprint;
  if(!x||!y||Math.abs(x.width*y.height-y.width*x.height)>.005*x.width*y.height)return false;
  const regions=new Array<number>(64).fill(0);
  let aa=0,bb=0,ab=0,as=0,bs=0,absolute=0;
  const n=x.grey.length;
  for(let i=0;i<n;i++){
    const a=x.grey[i],b=y.grey[i];
    aa+=a*a;bb+=b*b;ab+=a*b;as+=a;bs+=b;
    const d=Math.abs(a-b);absolute+=d;
    regions[Math.floor(i/(resolution*16))*8+Math.floor(i%resolution/16)]+=d;
  }
  const covariance=ab-as*bs/n,variation=Math.sqrt((aa-as*as/n)*(bb-bs*bs/n));
  return variation/n>32&&covariance/variation>=.995&&absolute/n<=3.5&&regions.every(value=>value<=8*16*16);
}

export async function groupCasterPhotos(images:readonly Image[],indexes:ReadonlySet<number>,fresh:ReadonlySet<number>) {
  const groups:CasterViewGroup[]=[];
  const pixels=(source:CasterSource)=>source.fingerprint?source.fingerprint.width*source.fingerprint.height:0;
  for(const [offset,image] of images.entries()){
    const index=offset+1;
    if(!indexes.has(index)&&!fresh.has(index))continue;
    const bytes=Buffer.from(image.data,'base64'),hash=createHash('sha256').update(bytes).digest('hex');
    const exact=groups.find(group=>group.members.some(source=>source.hash===hash));
    const fingerprint=exact?.preferred.fingerprint??await identify(bytes);
    const candidate={image,index,current:fresh.has(index),hash,fingerprint};
    const group=exact??groups.find(group=>sameExposure(group.preferred,candidate));
    if(group){
      group.members.push(candidate);
      if(pixels(candidate)>pixels(group.preferred))group.preferred=candidate;
    }else groups.push({members:[candidate],preferred:candidate});
  }
  return groups;
}
