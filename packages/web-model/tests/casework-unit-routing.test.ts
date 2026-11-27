import sharp from 'sharp';
import { afterEach, expect, it, vi } from 'vitest';
import type { FastSources } from '../src/fast-sources.js';
import { compileScene } from '../src/scene.js';
import { designWebFurniture } from '../src/design-web-furniture.js';

const collect=vi.hoisted(()=>vi.fn());
vi.mock('../src/fast-sources.js',async original=>({
  ...await original<typeof import('../src/fast-sources.js')>(),collectFastSources:collect,
}));
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});

const views:FastSources['views']=[700,900].map((widthMm,i)=>({
  image:1,widthMm,heightMm:1100,depthMm:420,bounds:{left:i*450,top:20,right:i*450+400,bottom:950},
  columns:[{leftMm:16,rightMm:widthMm-16,widthMm:widthMm-32,bottomMm:16,topMm:1084,shelfLevelsMm:[]}],
  measurements:[],shells:[],unresolved:[],
}));
const sources:FastSources={sizes:Array.from({length:3},()=>({width:1000,height:1000})),hints:[],views,
  roles:['layout','appearance','specification'],notes:[{image:3,role:'specification',transcribed:true,subject:'Отделка',
    requirements:['Корпус: ЛДСП Белый 16 мм.','Фасад: ЛДСП Белый 16 мм.'],layout:[],measured:[],uncertainty:[]}]};
const left={id:'left',kind:'cabinet',bbox:[30,120,350,920],faces:[{kind:'door',bbox:[30,120,350,620]}]};
const right={id:'right',kind:'cabinet',bbox:[540,120,970,920],
  faces:[{kind:'door',bbox:[540,120,970,920],count:2,repeat:'x'}]};
const nested={id:'lower',kind:'cabinet',bbox:[45,632,335,904],faces:[{kind:'drawer',bbox:[45,632,335,904]}]};

it.each(['вложенная секция','однозначный контур','полная разметка'])(
  'публикует подтверждённые корпуса без лишних запросов, когда вход — %s',async mode=>{
  collect.mockResolvedValue(sources);
  vi.stubEnv('OPENCODE_GO_API_KEY','offline-fixture');
  const ops:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(_url:unknown,init:RequestInit)=>{
    const request=JSON.parse(String(init.body)),ownership=request.messages[0].content.includes('furniture_reconcile_casework_units');
    ops.push(ownership?'ownership':'layout');
    if (!ownership) {
      const facts = JSON.parse(request.messages[1].content[0].text);
      expect(facts.readDrawing.unitsLeftToRight).toEqual([{ widthMm: 700, heightMm: 1100 }, { widthMm: 900, heightMm: 1100 }]);
    }
    const flush={...nested,bbox:[45,632,350,920],faces:[{kind:'drawer',bbox:[45,632,350,920]}]};
    const blocks=mode==='вложенная секция'?[left,nested,right]:mode==='однозначный контур'?[left,flush,right]:
      [{...left,faces:[...left.faces,...nested.faces]},right];
    const response=ownership?{status:'associated',sections:[{sectionId:'lower',ownerId:'left',edge:[[48,903],[332,903]]}]}:
      {visualImage:2,blocks,accessories:[]};
    return Response.json({model:'glm-5.3-flash',choices:[{finish_reason:'stop',
      message:{role:'assistant',content:JSON.stringify(response)}}]});
  }));
  const image=await sharp({create:{width:1000,height:1000,channels:3,background:'#ddd'}}).png().toBuffer();
  const images=[1,2,3].map(index=>({name:'источник-'+index+'.png',mimeType:'image/png' as const,
    source:'current' as const,sourceImageNumber:index,data:image.toString('base64')}));
  const result=await designWebFurniture({text:'Собери два шкафа по размерному чертежу и общему виду.',current:null,history:[],images});
  expect(ops).toEqual(mode==='вложенная секция'?['layout','ownership']:['layout']);
  expect(result.kind,result.text).toBe('propose');
  if(result.kind!=='propose')return;
  const scene=compileScene(result.spec);
  expect(result.caseworkSource?.layout.blocks).toMatchObject([
    {id:'left',dimensions:{widthMm:700,heightMm:1100,depthMm:420}},{id:'right',dimensions:{widthMm:900,heightMm:1100,depthMm:420}},
  ]);
  expect(scene.motions?.filter(motion=>motion.kind==='drawer')).toHaveLength(1);
});

it('возвращает обычное уточнение о самостоятельной тумбе, не пропуская её в компиляцию',async()=>{
  collect.mockResolvedValue(sources);
  vi.stubEnv('OPENCODE_GO_API_KEY','offline-fixture');
  const request=vi.fn(async(_url:unknown,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    const focus=body.messages[0].content.includes('furniture_reconcile_casework_units');
    const result=focus?{status:'unresolved',sectionId:'spare',reason:'independent'}:{
      visualImage:2,blocks:[left,right,{id:'spare',kind:'cabinet',bbox:[977,280,1000,880],
        faces:[{kind:'open',bbox:[977,280,1000,880]}]}],accessories:[],
    };
    return Response.json({model:'glm-5.3-flash',choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(result)}}]});
  });
  vi.stubGlobal('fetch',request);
  const image=await sharp({create:{width:1000,height:1000,channels:3,background:'#ddd'}}).png().toBuffer();
  const images=[1,2,3].map(index=>({name:'лист-'+index+'.png',mimeType:'image/png' as const,
    source:'current' as const,sourceImageNumber:index,data:image.toString('base64')}));
  const result=await designWebFurniture({text:'Шкаф и тумба по чертежу, как на общем виде.',current:null,history:[],images});
  expect(request).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({kind:'clarify',execution:'fast-casework',
    text:expect.stringContaining('Отдельный блок справа нужно включить')});
  expect(result.text).toContain('700 × 1100 × 420 мм и 900 × 1100 × 420 мм');
  expect(result).not.toHaveProperty('spec');
});
