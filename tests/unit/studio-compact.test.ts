import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {expect, it, vi} from 'vitest';
import {compactLibrary} from '../../studio/library/compact.js';
import {libraryTools, type Library} from '../../studio/library/tools.js';
import {search} from '../../studio/library/search.js';

type Drawing='left'|'right'|'shelves'|'tall'|'blank';
async function drawing(style:Drawing,fill='#c48c58',paper='#ffffff',pad=8){
  const width=style==='tall'?76:156,height=style==='tall'?155:80;
  const panel=(x:number,y:number,w:number,h:number,background=fill)=>({
    left:x+pad,top:y+pad,input:{create:{width:w,height:h,channels:4 as const,background}},
  });
  const panels=style==='blank'?[]:[
    panel(0,0,width,height),panel(4,4,width-8,height-8,'#ede7d6'),
    ...[1,2,3].map(i=>style==='shelves'?panel(4,19*i,width-8,3):
      panel(style==='right'?width-50:4,19*i,46,3)),
    ...style==='shelves'?[]:[panel(style==='right'?width-54:50,4,4,height-8)],
  ];
  return sharp({create:{width:width+pad*2,height:height+pad*2,channels:4,background:paper}})
    .composite(panels).png().toBuffer();
}
const image=(bytes:Buffer)=>({type:'image' as const,mimeType:'image/png',data:bytes.toString('base64')});

function fixture(samples:Record<string,Buffer>){
  const names=Object.keys(samples);
  const data:Library['snapshot']['data']={
    version:1,dict:{family:[]},codebook:[],
    sources:names.map(key=>({key,format:'skp',links:[{project:'private',product:'hidden',priority:'engineering'}]})),
    records:names.map(key=>({key,model:{key,components:[],placements:[],catalog:[]},assignments:[],nodes:[],indexable:[]})),
    sketches:names.map(ref=>({group:'private',modelKeys:[ref],ambiguous:false,relation:'sameRecordOnly',
      images:[{ref,hash:createHash('sha256').update(samples[ref]).digest('hex')}]})),
  };
  const load=vi.fn(async(ref:string)=>samples[ref]);
  const library=compactLibrary({data,image:load});
  return {library,load,data,rank:library.visual!};
}

it('сопоставляет пропорции и расположение секций после сжатия, смены фона и масштаба',async()=>{
  const {library,rank,data}=fixture({
    a:await drawing('right'),b:await drawing('tall'),c:await drawing('shelves'),d:await drawing('left'),
  });
  const bytes=await sharp(await drawing('left','#bc8355','#f8f6f1',48)).resize(486).jpeg({quality:58}).toBuffer();
  const photo={...image(bytes),mimeType:'image/jpeg'};
  const visual=await rank(photo);
  expect(visual.size).toBe(4);
  expect([...visual.values()].every(value=>value>=0 && value<=1)).toBe(true);
  expect(search(data,{kind:'model',text:'SketchUp'},{visual}).items[0])
    .toMatchObject({ref:'M:d',visual:{ref:'I:d',relation:'sameRecordOnly'}});
  const result=await libraryTools(library,()=>[photo],true)[0].execute('find',{imageIndex:0,kind:'image',limit:1});
  expect(JSON.stringify(result)).toContain('I:d');
  expect(JSON.stringify(result)).toMatch(/приблизительн/iu);
  expect(JSON.stringify(result)).not.toMatch(/hidden|private/);
});

it('отличает близкие положения одной перегородки после уменьшения JPEG',async()=>{
  async function render(left:number){
    const block=(x:number,y:number,width:number,height:number,background:string)=>({
      left:x,top:y,input:{create:{width,height,channels:3 as const,background}},
    });
    return sharp({create:{width:720,height:540,channels:3,background:'#f7f6f1'}}).composite([
      block(34,100,650,340,'#c5a274'),block(40,106,638,328,'#f9eddb'),block(left,106,18,328,'#ac5c32'),
    ]).jpeg({quality:79}).toBuffer();
  }
  const exact=await render(214);
  const {rank}=fixture({a:await render(246),b:await render(230),c:exact});
  const data=await sharp(exact).resize(215).jpeg({quality:71}).toBuffer();
  const result=await rank({...image(data),mimeType:'image/jpeg'});
  expect(result.get('I:c')).toBeGreaterThan(result.get('I:a')!);
  expect(result.get('I:c')).toBeGreaterThan(result.get('I:b')!);
});

it('различает оттенки одинаковой конструкции, поддерживает прозрачность и не ранжирует пустые листы',async()=>{
  const {rank}=fixture({a:await drawing('left','#347bd5'),b:await drawing('left','#e0441f'),c:await drawing('blank')});
  const result=await rank(image(await drawing('left','#e44a23','transparent',28)));
  expect(result.get('I:b')).toBeGreaterThan(result.get('I:a')!);
  expect(result.has('I:c')).toBe(false);
  expect((await rank(image(await drawing('blank')))).size).toBe(0);
});

it('строит индекс по первому запросу, переиспользует одинаковые байты и разделяет кэши снимков',async()=>{
  const a=await drawing('left'),b=await drawing('right');
  const {load,rank}=fixture({a,b,copy:a});
  expect(load).not.toHaveBeenCalled();
  let active=0,peak=0;
  load.mockImplementation(async ref=>{
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setTimeout(resolve,5));
    active--;
    return ref==='b'?b:a;
  });
  const [scores]=await Promise.all([rank(image(a)),rank(image(b))]);
  expect(scores.size).toBe(3);
  expect(scores.get('I:a')).toBe(scores.get('I:copy'));
  expect(peak).toBe(1);
  await rank(image(b));
  expect(load).toHaveBeenCalledTimes(2);
  const other=fixture({a});
  await other.rank(image(a));
  expect(other.load).toHaveBeenCalledOnce();
});

it('учитывает отмену до чтения и при построении индекса, следующий запрос продолжает работать',async()=>{
  const a=await drawing('left'),b=await drawing('right');
  const {load,rank}=fixture({a,b});
  await expect(rank(image(a),AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
  expect(load).not.toHaveBeenCalled();
  const abort=new AbortController();
  load.mockImplementationOnce(async()=>{abort.abort();return a;});
  await expect(rank(image(a),abort.signal)).rejects.toMatchObject({name:'AbortError'});
  expect(load).toHaveBeenCalledOnce();
  expect((await rank(image(b))).size).toBe(2);
});

it('не кэширует сбой чтения и не позволяет повреждённому эскизу закрыть остальные',async()=>{
  const a=await drawing('left'),b=await drawing('right');
  const {rank,load}=fixture({a,b,c:Buffer.from('bad')});
  load.mockRejectedValueOnce(new Error('private-path'));
  expect([...(await rank(image(b))).keys()]).toEqual(['I:b']);
  expect([...(await rank(image(a))).keys()]).toEqual(['I:a','I:b']);
  await expect(rank(image(Buffer.from('bad')))).rejects.toThrow();
});
