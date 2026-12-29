import sharp from 'sharp';
import type { Library } from './tools.js';

type Features={aspect:number; edges:Float32Array; shape:Float32Array; color:number[]};
const grid=8;
const cells=grid*grid;

function normalize(histogram:Float32Array) {
  const total=histogram.reduce((a,b)=>a+b,0);
  if(total)for(let i=0;i<histogram.length;i++)histogram[i]=Math.sqrt(histogram[i]/total);
  return histogram;
}

// Выделяем однотонный фон по периметру. У фотографии в интерьере сохраняем весь кадр.
async function describe(bytes:Buffer):Promise<Features|null>{
  const {data,info:{width:w,height:h}}=await sharp(bytes).rotate().resize(180,180,{fit:'inside'})
    .toColourspace('srgb').ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const border:number[]=[];
  for(let i=0;i<w*h;i++)if(i<w || i>=w*h-w || i%w===0 || i%w===w-1)border.push(i*4);
  const bg=[0,1,2,3].map(c=>border.map(i=>data[i+c]).sort((a,b)=>a-b)[Math.floor(border.length/2)]);
  const clear=bg[3]<64;
  const contrast=(i:number)=>clear ? data[i+3] :
    Math.max(Math.abs(data[i]-bg[0]),Math.abs(data[i+1]-bg[1]),Math.abs(data[i+2]-bg[2]));
  const trim=border.filter(i=>contrast(i)<25).length>border.length*.8;
  const light=new Float32Array(w*h), ink=new Float32Array(w*h);
  let left=w,right=-1,top=h,bottom=-1;
  for(let p=0;p<ink.length;p++){
    const i=p*4,x=p%w,y=Math.floor(p/w);
    const alpha=data[i+3]/255;
    light[p]=alpha*(.299*data[i]+.587*data[i+1]+.114*data[i+2])+(1-alpha)*255;
    ink[p]=trim?Math.max(0,Math.min(1,(contrast(i)-14)/25)):alpha;
    if(ink[p]<.5)continue;
    left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
  }
  if(left>=right || top>=bottom)return null;
  const width=right-left+1,height=bottom-top+1;
  const edges=new Float32Array(cells*4),shape=new Float32Array(cells),color=[0,0,0];
  let weight=0;
  // Координаты ячеек нормированы на область предмета. Стороны сравниваются отдельно.
  for(let y=top;y<=bottom;y++)for(let x=left;x<=right;x++){
    const p=y*w+x;
    const u=(x-left+.5)*(grid-1)/width, v=(y-top+.5)*(grid-1)/height;
    const i=Math.floor(u),j=Math.floor(v),slot=j*grid+i;
    const a=u-i,b=v-j;
    shape[slot]+=ink[p]*(1-a)*(1-b);
    shape[slot+1]+=ink[p]*a*(1-b);
    shape[slot+grid]+=ink[p]*(1-a)*b;
    shape[slot+grid+1]+=ink[p]*a*b;
    for(let i=0;i<3;i++)color[i]+=ink[p]*data[p*4+i];
    weight+=ink[p];
    if(!x || !y || x===w-1 || y===h-1)continue;
    const dx=light[p+1]-light[p-1],dy=light[p+w]-light[p-w];
    const strength=Math.hypot(dx,dy);
    if(strength<12)continue;
    // Контур между ячейками распределяем по четырём соседям. Это сохраняет
    // небольшое смещение перегородки и сглаживает ошибки после сжатия JPEG.
    const angle=(Math.round(Math.atan2(dy,dx)*4/Math.PI)+4)%4;
    const k=4*slot+angle,amount=Math.sqrt(strength);
    edges[k]+=amount*(1-a)*(1-b);
    edges[k+4]+=amount*a*(1-b);
    edges[k+4*grid]+=amount*(1-a)*b;
    edges[k+4*grid+4]+=amount*a*b;
  }
  return {aspect:width/height,shape:normalize(shape),edges:normalize(edges),color:color.map(v=>v/weight)};
}

function overlap(a:Float32Array,b:Float32Array){
  let score=0;
  for(let i=0;i<a.length;i++)score+=a[i]*b[i];
  return score;
}

function similarity(a:Features,b:Features){
  const format=Math.min(a.aspect,b.aspect)/Math.max(a.aspect,b.aspect);
  const color=Math.exp(-Math.hypot(...a.color.map((v,i)=>v-b.color[i]))/85);
  return Math.min(1,Math.sqrt(format)*(
    .55*overlap(a.edges,b.edges)+.25*overlap(a.shape,b.shape)+.2*color));
}

export function compactLibrary(snapshot:Library['snapshot']):Library {
  // Один снимок на кэш. Совместные запросы дожидаются того же чтения и декодирования.
  const cache=new Map<string,Promise<Features|null>>();
  const images=snapshot.data.sketches.flatMap(link=>link.images);
  return {
    snapshot,
    visualNote:'Приблизительное сходство по форме, расположению элементов и цвету. Сверьте эскиз и конструкцию.',
    async visual(photo,signal){
      signal?.throwIfAborted();
      const query=await describe(Buffer.from(photo.data,'base64'));
      signal?.throwIfAborted();
      const scores=new Map<string,number>();
      if(!query)return scores;
      for(const {ref,hash} of images){
        let entry=cache.get(hash);
        if(!entry){
          entry=snapshot.image(ref).then(describe).catch(()=>{
            cache.delete(hash);
            return null;
          });
          cache.set(hash,entry);
        }
        const features=await entry;
        signal?.throwIfAborted();
        if(features)scores.set('I:'+ref,similarity(query,features));
      }
      return scores;
    },
  };
}
