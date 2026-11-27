import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { readMeasuredProfiledCasework } from '../src/casework-profile-measured.js';
import { measuredRepeatedRelief } from '../src/casework-relief-optics.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { FastSources } from '../src/fast-sources.js';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import type { WebTurnInput } from '../src/planner.js';
import { withTurnCheckpoints } from '../src/validated-step-cache.js';

const brief='Собери подвесную тумбу с фрезерованными фасадами. Габариты изделия 980×270×380 мм. Низ корпуса на высоте 690 мм от пола. Два выдвижных ящика.';
const roles:FastPerception['sources']=[{image:1,role:'appearance'}];
const visual={status:'row',kind:'drawers',style:'stepped',corners:'square',pull:null};
const size={width:1020,height:600};

function panel(join:boolean) {
  const width=900,height=260, data=Buffer.alloc(width*height,190);
  const rect=(l:number,t:number,r:number,b:number,value=84)=>{
    for(let y=t;y<b;y++)data.fill(value,y*width+l,y*width+r);
  };
  for(const x of [0,450])for(const inset of [32,62,94]){
    rect(x+inset,inset,x+450-inset,inset+5);
    rect(x+inset,height-inset-5,x+450-inset,height-inset);
    rect(x+inset,inset,x+inset+5,height-inset);
    rect(x+450-inset-5,inset,x+450-inset,height-inset);
  }
  if(join)rect(447,0,453,height,35);
  return sharp(data,{raw:{width,height,channels:1}}).png().toBuffer();
}

async function scenario(join=true) {
  const image=await sharp({create:{...size,channels:3,background:'#6e6560'}})
    .composite([{input:await panel(join),left:60,top:194}]).png().toBuffer();
  const input:WebTurnInput={text:brief,current:null,history:[],images:[{name:'front.png',mimeType:'image/png',data:image.toString('base64')}]};
  const sources:FastSources={roles:['appearance'],sizes:[size],views:[],notes:[],hints:[]};
  const prior:FastPerception={visualImage:1,sources:roles,accessories:[],blocks:[{id:'body',kind:'cabinet',bbox:[58,322,942,757],
    faces:[{kind:'drawer',count:2,repeat:'x',bbox:[60,325,940,756]}]}]};
  return {input,sources,prior,image};
}

it('отличает отдельные фасады от двух декоративных рисунков на одном полотне',async()=>{
  const read=(image:Buffer)=>measuredRepeatedRelief(image,{count:2,arrangement:'x'});
  expect(await read(await panel(true))).toMatchObject({rings:3,seams:[.5]});
  expect(await read(await panel(false))).toBeUndefined();
});

it('использует сохранённый вид для одного чтения внешних признаков и повторяет сборку из проверенного шага',async()=>{
  const {input,sources,prior,image}=await scenario();
  const response:ProviderMessage={role:'assistant',content:'```json\n'+JSON.stringify(visual)+'\n```'};
  const call=vi.fn(async(_request:ModelCall)=>response), values=new Map<string,unknown>();
  const run=()=>withTurnCheckpoints({values,save:async()=>{}},()=>readMeasuredProfiledCasework(input,sources,{session:'saved-front',deadline:Infinity,call},
    {roles,prior,authored:brief}));
  const first=await run();
  expect(first?.details).toMatchObject({image:1,ringEvidence:'rectified-image',features:{kind:'drawers',count:2,arrangement:'x',relief:{rings:3}}});
  expect(first?.details.features.pull).toBeUndefined();
  expect(first?.layout).toEqual(prior);
  expect(call).toHaveBeenCalledTimes(1);
  const [request]=call.mock.calls[0];
  expect(request.outputValidator?.operation).toBe('furniture_read_profile_visual_facts');
  expect(JSON.stringify(request.messages).match(/data:image/gu)).toHaveLength(1);
  expect(JSON.stringify(request.messages)).toContain(image.toString('base64'));
  expect(await run()).toEqual(first);
  expect(call).toHaveBeenCalledTimes(1);
});

it('оставляет смешанные фасады и отдельные изделия штатному построителю',async()=>{
  const {input,sources,prior}=await scenario();
  const guard=vi.fn(async():Promise<ProviderMessage>=>{throw Error('Узкое чтение здесь не нужно.');});
  const run=(layout:FastPerception,authored:string)=>readMeasuredProfiledCasework(input,sources,{session:'mixed',deadline:Infinity,call:guard},
    {roles,prior:layout,authored});
  const fascia=structuredClone(prior);
  fascia.blocks[0].faces.push({kind:'fixed',surface:'front',bbox:[544,338,885,549]});
  for(const result of await Promise.all([
    run(fascia,brief),run(prior,brief+' Нужны две тумбы.'),run(prior,brief+' Правый фасад покрыть синей эмалью.'),
    run(prior,brief+' Справа открытая ниша с подсветкой.'),
  ]))expect(result).toBeUndefined();
  expect(guard).not.toHaveBeenCalled();
});

it.each([
  ['иной состав',{status:'other'},brief],
  ['пропущена подписанная ручка',visual,brief+' Ручки на выбор заказчика.'],
  ['незакрытый JSON','```json\n'+JSON.stringify(visual),brief],
  ['нет содержимого',null,brief],
] as const)('передаёт детали на штатный путь при результате «%s»',async(_rule,answer,authored)=>{
  const {input,sources,prior}=await scenario();
  const call=vi.fn(async():Promise<ProviderMessage>=>({role:'assistant',content:typeof answer==='object'&&answer!==null?JSON.stringify(answer):answer}));
  expect(await readMeasuredProfiledCasework(input,sources,{session:'invalid',deadline:Infinity,call},{roles,prior,authored})).toBeUndefined();
  expect(call).toHaveBeenCalledTimes(1);
});
