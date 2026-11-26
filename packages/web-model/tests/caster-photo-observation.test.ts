import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { readGuidedCasterView } from '../src/caster-mounted-view.js';
import { readNewMountedCasterPhoto,readNewMountedCasterPhotos } from '../src/caster-photo-observation.js';
import type { MountedCasterGuide } from '../src/caster-mounted-view.js';
import type { WebTurnInput } from '../src/planner.js';

const body={width:560,height:650,depth:410,lift:68};
const image=()=>sharp(Buffer.from(`<svg width="800" height="800">
  <rect width="800" height="800" fill="#999"/>
  <rect x="199" y="180" width="402" height="467" fill="#f5f2eb"/>
  <rect x="251" y="651" width="15" height="8" fill="#222"/><rect x="538" y="651" width="15" height="8" fill="#222"/>
  <circle cx="252" cy="679" r="19" fill="#202020"/><circle cx="551" cy="679" r="19" fill="#252525"/>
  <rect y="698" width="800" height="102" fill="#ababa8"/>
</svg>`)).png().toBuffer();

it('принимает структурно равносильные поля GLM, оставляя закрытые места без измеренной посадки',async()=>{
  const bytes=await image(), upload={mimeType:'image/png' as const,data:bytes.toString('base64'),source:'current' as const};
  const input:WebTurnInput={text:'Уточни расположение роликов по новому ракурсу.',images:[upload],history:[],current:null};
  const call=vi.fn().mockResolvedValue({role:'assistant',content:JSON.stringify({
    kind:'mounted',space:'normalized',visibleSide:'neither',supportSurface:'grid',
    front:[[250,225],[750,225],[750,809],[250,809]],
    wheels:{left:[284,818,341,875],right:[661,818,717,875]},
    casters:{rubber:'clear',attachment:'occluded',floor:'clear'},item:'Подвижная тумба',
  })});
  const result=await readNewMountedCasterPhoto(input,{
    image:upload,index:1,hash:'test',current:true,fingerprint:{width:800,height:800,grey:Buffer.alloc(0)},
  },{...body,drawers:3},{session:'mounted-observation',deadline:Infinity,call});
  expect(call).toHaveBeenCalledTimes(1);
  expect(()=>call.mock.calls[0][0].outputValidator.validate({content:'{"kind":"bad"}'})).toThrow();
  expect(result).toEqual({reason:'grid-placement'});
});

it('сверяет чистые колесные зоны с пикселями и исключает перенос разметки на соседний объект',async()=>{
  const pixels=await image();
  const guide:MountedCasterGuide={front:[[199,180],[601,180],[601,647],[199,647]],
    supportSurface:'continuous',visibleSide:'neither',wheels:[
      {bounds:[231,650,273,698],rubber:'clear',attachment:'clear',floor:'clear'},
      {bounds:[530,650,572,698],rubber:'clear',attachment:'clear',floor:'clear'},
    ]};
  const tracked=await readGuidedCasterView(pixels,guide,body);
  expect(tracked).toHaveProperty('view');
  guide.wheels[1].bounds=[667,650,710,701];
  expect(await readGuidedCasterView(pixels,guide,body)).toHaveProperty('reason');
});

it('обрабатывает двадцать ракурсов одним пакетом и перечитывает только пропущенный номер',async()=>{
  const bytes=await sharp({create:{width:40,height:50,channels:3,background:'#aaa'}}).png().toBuffer();
  const upload={mimeType:'image/png' as const,data:bytes.toString('base64'),source:'current' as const};
  const sources=Array.from({length:20},(_,i)=>({index:i+3,image:upload,hash:'input-'+i,current:true,
    fingerprint:{width:40,height:50,grey:Buffer.alloc(0)}}));
  const input:WebTurnInput={text:'Уточни опоры по всем фото.',current:null,history:[],images:sources.map(s=>s.image)};
  const seen=sources.filter(source=>source.index!==13).reverse();
  const call=vi.fn().mockResolvedValueOnce({role:'assistant',content:JSON.stringify({observations:
    seen.map(source=>({image:source.index,observation:{kind:'unresolved',reason:'body-cropped'}}))})})
    .mockResolvedValueOnce({role:'assistant',content:'{"kind":"unresolved","reason":"different-item"}'});
  const result=await readNewMountedCasterPhotos(input,sources,{...body,drawers:3},{session:'gallery',deadline:Infinity,call});
  expect(result.size).toBe(20);
  expect(result.get(13)).toMatchObject({reason:'different-item'});
  for(const source of seen)expect(result.get(source.index)).toEqual({reason:'body-cropped'});
  expect(call.mock.calls.map(([request])=>request.messages.at(-1).content.filter((p:{type:string})=>p.type==='image_url').length)).toEqual([20,1]);
});
