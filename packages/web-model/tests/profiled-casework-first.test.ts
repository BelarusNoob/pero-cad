import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { readCaseworkMountDatum } from '../src/casework-mount-datum.js';
import { readProfiledFrontDetails } from '../src/casework-profile-perception.js';
import { measuredReliefRings } from '../src/casework-relief-optics.js';
import { explicitEnvelope } from '../src/dimensions.js';
import { emptyDimensionSources, prepareCaseworkDimensions } from '../src/dimension-casework.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { readFastPerception, type FastPerception } from '../src/fast-perception.js';
import type { FastSources } from '../src/fast-sources.js';
import type { WebTurnInput } from '../src/planner.js';
import { explicitSourceRoles } from '../src/reference-context.js';
import { compileScene } from '../src/scene.js';
import { withTurnCheckpoints } from '../src/validated-step-cache.js';

const collect = vi.hoisted(() => vi.fn());
vi.mock('../src/fast-sources.js', async original => ({ ...await original<typeof import('../src/fast-sources.js')>(), collectFastSources: collect }));

const request = 'Сделай подвесную консоль с фрезированными фасадами. Информация о материалах содержится на втором скриншоте. ' +
  'Размеры — 980×280×380 мм, крепится к стене на высоте 690мм.';
const card = ['Корпус: МДФ, эмаль по RAL на выбор. Внутренние ящики ЛДСП.', 'Фасады: МДФ фрезерованный, эмаль.',
  'Фурнитура: направляющие Blum 2 к-та.', 'Навесы CAMAR', 'Ручки на выбор заказчика'];
const profile = { kind:'drawers', count:2, arrangement:'x', relief: {rings:3,style:'stepped',corners:'square',insetRatio:.13,stepRatio:.10,widthRatio:.07},
  pull:{kind:'bar',section:'rectangular',orientation:'horizontal',lengthRatio:.36,finish:'brass'},
  basis:'Два видимых фасада с тремя замкнутыми рамками и двумя собственными ручками.' } as const;

async function input(text = request): Promise<WebTurnInput> {
  const bytes = await sharp({create:{width:480,height:290,channels:3,background:'#aaa598'}}).png().toBuffer();
  return { text, history:[], current:null, sessionId:'profiled-cold-test', images:[1,2].map(number=>({name:'source-'+number+'.png',
    mimeType:'image/png' as const, data:bytes.toString('base64'), byteLength:bytes.length, source:'current' as const, sourceImageNumber:number})) };
}

describe('первый ход для прямоугольного корпуса с фасадным профилем', () => {
  it('привязывает материалы к исходному порядковому номеру и различает мировые отметки корпуса и крепежа', async () => {
    expect(explicitSourceRoles(await input())(2)).toBe('specification');
    expect(explicitSourceRoles(await input('Материалы — на втором скриншоте.'))(2)).toBe('specification');
    expect(explicitSourceRoles(await input('Материалы не на втором скриншоте.'))(2)).toBeUndefined();
    expect(readCaseworkMountDatum(request)).toEqual({axis:'bottom',heightMm:690});
    expect(readCaseworkMountDatum('Навесная тумба. Верхняя кромка корпуса на высоте 1,04 м от пола.')).toEqual({axis:'top',heightMm:1040});
    expect(readCaseworkMountDatum('Консоль подвесная. Центр корпуса на высоте 800 мм от пола.')).toEqual({axis:'center',heightMm:800});
    expect(readCaseworkMountDatum('Тумба подвесная. Ось монтажной шины на высоте 0,8 м.')).toEqual({axis:'hardware',heightMm:800});
    expect(readCaseworkMountDatum('Сделай комод на роликах. Низ на высоте 59 мм.')).toEqual({axis:'bottom',heightMm:59});
    expect(readCaseworkMountDatum('У шкафа дверцы на роликах. Низ на высоте 59 мм.')).toBeUndefined();
    expect(explicitEnvelope('Фрезерованная консоль 980×280×380 мм.')).toEqual({width:980,height:280,depth:380});
    expect(explicitEnvelope('Ширина изделия 980 мм; высота корпуса 280 мм; глубина 380 мм; крепится к стене на высоте 690 мм.'))
      .toEqual({width:980,height:280,depth:380});
  });

  it('дочитывает только отсутствующую форму пояса без замены уже установленного числа фасадов', async () => {
    const original=await input(), layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'},{image:2,role:'specification'}],
      accessories:[],blocks:[{id:'shell',kind:'cabinet',bbox:[100,100,900,900],faces:[{kind:'drawer',count:2,repeat:'x',bbox:[110,110,890,890]}]}]};
    const values=new Map<string,unknown>(), save=vi.fn(async()=>{});
    const call=vi.fn().mockResolvedValueOnce({role:'assistant',content:JSON.stringify({status:'read',features:{kind:'drawers',count:2,
      arrangement:'x',basis:profile.basis}})}).mockResolvedValueOnce({role:'assistant',content:JSON.stringify({
        status:'read',features:{count:7,relief:profile.relief},pull:profile.pull})});
    const run=()=>withTurnCheckpoints({values,save},()=>readProfiledFrontDetails(original,layout,
      [{width:480,height:290},{width:480,height:290}],[],{call,session:'profiled',deadline:Infinity}));
    const result=await run();
    expect(result.details?.features).toMatchObject({kind:'drawers',arrangement:'x',count:2,relief:{rings:3},pull:profile.pull});
    expect(call).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(call.mock.calls[1][0].messages)).toContain('Перепроверь только недостающее relief');
    expect([...values.values()].some(value=>(value as {status?:string}).status==='partial')).toBe(true);
    expect((await run()).details?.features.count).toBe(2);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('корректирует визуальный счёт по независимым замкнутым рядам и не принимает горизонтальные тени за контуры', async () => {
    const render=async (sides:boolean)=>{
      const data=Buffer.alloc(900*260,190);
      const rect=(l:number,t:number,r:number,b:number)=>{for(let y=t;y<b;y++)data.fill(95,y*900+l,y*900+r);};
      for(const from of [0,450])for(const inset of [32,62,94]){
        rect(from+inset,inset,from+450-inset,inset+5);
        rect(from+inset,260-inset-5,from+450-inset,260-inset);
        if(sides){rect(from+inset,inset,from+inset+5,260-inset);rect(from+450-inset-5,inset,from+450-inset,260-inset);}
      }
      return sharp(data,{raw:{width:900,height:260,channels:1}}).png().toBuffer();
    };
    expect(await measuredReliefRings(await render(true),{...profile,relief:{...profile.relief,rings:2}})).toBe(3);
    expect(await measuredReliefRings(await render(false),profile)).toBeUndefined();
  });

  it('изолирует незаявленную величину в dimensions, оставляя точное фото и независимые поля', async () => {
    const snapshot = {visualImage:1,sources:[{image:1,role:'appearance'},{image:2,role:'specification'}],blocks:[{id:'shell',kind:'cabinet',
      bbox:[50,50,420,220],dimensions:{widthMm:555,floorElevationMm:999},faces:[{kind:'drawer',count:2,repeat:'x',bbox:[55,60,416,213]}]}]};
    const sizes = [{width:480,height:290},{width:480,height:290}];
    const read=readFastPerception(await input(),{role:'assistant',content:'```json\n'+JSON.stringify(snapshot)+'\n```'},'json',sizes);
    expect(read.blocks[0].dimensions).toEqual({widthMm:555});
    expect(read.blocks[0].mounting).toEqual({support:'wall',evidence:'brief'});
    expect(read.blocks[0].faces[0]).toMatchObject({kind:'drawer',count:2,repeat:'x'});
    expect(()=>readFastPerception({images:[{},{}] as WebTurnInput['images']},{role:'assistant',content:JSON.stringify({...snapshot,visualImage:2})},'json',sizes)).toThrow();
  });

  it('читает общий вид и детали пошагово, проверяет габариты и переиспользует типизированные снимки чтения', async () => {
    const sources:FastSources={roles:[undefined,'specification'],sizes:[{width:480,height:290},{width:480,height:290}],views:[],hints:[],
      notes:[{image:2,role:'specification',subject:'Карточка',transcribed:true,requirements:card,layout:[],measured:[],uncertainty:[]}]};
    collect.mockResolvedValue(sources);
    const wire:{detail:boolean;images:number;json?:string}[]=[];
    vi.stubEnv('OPENCODE_GO_API_KEY','offline-fixture');
    vi.stubGlobal('fetch',vi.fn(async(_url:unknown, request:RequestInit)=>{
      const call=JSON.parse(String(request.body));
      const detail=call.messages[0].content.includes('furniture_read_profiled_fronts');
      if (!detail) expect(JSON.parse(call.messages[1].content[0].text)).not.toHaveProperty('readDrawing');
      wire.push({detail,json:call.response_format?.type,images:call.messages.flatMap((m:{content:string|{type:string}[]})=>
        typeof m.content==='string'?[]:m.content).filter((p:{type:string})=>p.type==='image_url').length});
      const observation=detail?{status:'read',features:JSON.stringify(profile)}:{visualImage:1,blocks:[{id:'shell',kind:'cabinet',name:'Консоль',
        bbox:[50,50,420,220],dimensions:{floorElevationMm:1122},faces:[{kind:'drawer',count:2,repeat:'x',bbox:[55,60,416,213]}]}],
        accessories:[{id:'ceiling-lamp',parentId:'shell',kind:'light',bbox:[152,0,188,23]},
          {id:'separate-furniture',parentId:'shell',kind:'seat',bbox:[22,219,390,279]}]};
      return new Response(JSON.stringify({model:'glm-5.3-flash',choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(observation)}}]}),
        {headers:{'content-type':'application/json'}});
    }));
    try {
      const { designWebFurniture } = await import('../src/design-web-furniture.js');
      const original=await input(), values=new Map<string,unknown>(), save=vi.fn(async()=>{});
      const run=()=>withTurnCheckpoints({values,save},()=>designWebFurniture(original));
      const result=await run();
      expect(result.kind,result.text).toBe('propose');
      if(result.kind!=='propose')throw Error(result.text);
      expect(wire).toEqual([{detail:false,images:1,json:'json_object'},{detail:true,images:4,json:'json_object'}]);
      const scene=compileScene(result.spec), module=result.spec.modules[0];
      expect(module).toMatchObject({width:980,height:280,depth:380,y:690,drawers:2,drawerLayout:'side-by-side',
        boardMaterial:'board-enamel-ivory',frontMaterial:'front-enamel-ivory',hanging:{family:'camar'},
        drawerBox:{materialId:'board-plain-white-15',runner:{family:'generic',brand:'BLUM'}}});
      expect(scene.panels.filter(panel=>panel.role==='drawer-front').map(p=>p.milling?.length)).toEqual([3,3]);
      expect(new Set(scene.solids?.filter(solid=>solid.role==='handle').map(solid=>solid.groupId)).size).toBe(2);
      expect(scene.motions?.filter(motion=>motion.kind==='drawer')).toHaveLength(2);
      expect(scene.bounds.min[1]).toBe(690);
      expect(scene.bounds.max[1]).toBe(970);
      expect(Math.max(...scene.panels.map(p=>p.max[2]))-Math.min(...scene.panels.map(p=>p.min[2]))).toBe(380);
      expect(result.caseworkSource?.layout.blocks[0].profiledFront?.image).toBe(1);
      expect(result.caseworkSource?.layout.accessories).toEqual([]);
      expect((await run()).kind).toBe('propose');
      expect(wire).toHaveLength(2);
      expect(save.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify([...values.values()])).not.toMatch(/data:image|tool_calls|reasoning/iu);

      const missing=await designWebFurniture(await input('Сделай подвесную тумбу с фрезерованными фасадами по фото.'));
      expect(missing).toMatchObject({kind:'clarify',dimensionPrompt:{missing:['width','height','depth','elevation'],canEstimate:true}});
      expect(wire).toHaveLength(2);
    } finally {vi.unstubAllGlobals();vi.unstubAllEnvs();}
  });

  it('пересчитывает названную верхнюю точку и компилирует другую компоновку как ряд по высоте', () => {
    const text='Тумба подвесная. Размеры изделия 720×690×420 мм. Верхняя кромка корпуса на высоте 1,32 м от пола. Корпус: МДФ, эмаль. Фасады: МДФ, эмаль. Без ручек.';
    const result=compileFastCasework({brief:text,notes:[],layout:{visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],
      blocks:[{id:'body',kind:'cabinet',name:'Тумба',bbox:[0,0,1000,1000],mounting:{support:'wall',evidence:'brief'},
        faces:[{kind:'drawer',count:3,repeat:'y',bbox:[0,0,1000,1000]}],profiledFront:{image:1,regions:[[0,0,480,290]],
          features:{...profile,count:3,arrangement:'y',relief:{...profile.relief,rings:2}}}}]}});
    const scene=compileScene(result.spec);
    expect(scene.bounds.min[1]).toBe(630);
    expect(scene.bounds.max[1]).toBe(1320);
    expect(scene.panels.filter(p=>p.role==='drawer-front').map(p=>p.milling?.length)).toEqual([2,2,2]);
    expect(new Set(scene.panels.filter(p=>p.role==='drawer-front').map(p=>p.min[1])).size).toBe(3);
    expect(scene.solids?.filter(p=>p.role==='handle')??[]).toHaveLength(0);
  });

  it('сразу собирает подписанную консоль с фрезерованным рядом и отдельной освещённой нишей',async()=>{
    const text='Сделай подвесную консоль с фрезерованными фасадами. Материалы на втором скриншоте. '+
      'Размеры корпуса 1100×520×430 мм, низ на высоте 800 мм. Справа открытая ниша с подсветкой 3000 K.';
    collect.mockResolvedValue({roles:[undefined,'specification'],sizes:[{width:480,height:290},{width:480,height:290}],views:[],hints:[],
      notes:[{image:2,role:'specification',subject:'Карточка',transcribed:true,requirements:card,layout:[],measured:[],uncertainty:[]}]});
    const calls=vi.fn(async(_url:unknown,init:RequestInit)=>{
      const request=JSON.parse(String(init.body)),detail=request.messages[0].content.includes('furniture_read_profiled_fronts');
      const value=detail?{status:'read',features:{...profile,arrangement:'y',relief:{...profile.relief,rings:2}}}:
        {visualImage:1,blocks:[{id:'console',kind:'cabinet',name:'Консоль',bbox:[40,38,440,250],faces:[
          {kind:'drawer',count:2,repeat:'y',bbox:[40,38,258,250]},
          {kind:'open',bbox:[258,38,440,250]},
        ]}],accessories:[{id:'strip',parentId:'console',kind:'light',projection:'flush',bbox:[275,55,421,63]}]};
      return Response.json({model:'glm-5.3-flash',choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(value)}}]});
    });
    vi.stubEnv('OPENCODE_GO_API_KEY','offline-fixture');
    vi.stubGlobal('fetch',calls);
    try{
      const {designWebFurniture}=await import('../src/design-web-furniture.js');
      const result=await designWebFurniture(await input(text));
      expect(result.kind,result.text).toBe('propose');
      if(result.kind!=='propose')return;
      expect(result.text).toMatch(/1\s?100 × 520 × 430 мм/u);
      expect(result.text.length).toBeLessThan(380);
      expect(calls).toHaveBeenCalledTimes(2);
      const scene=compileScene(result.spec);
      expect(scene.panels.filter(panel=>panel.role==='drawer-front').map(panel=>panel.milling?.length)).toEqual([2,2]);
      expect(scene.solids?.find(part=>part.role==='lighting')).toBeDefined();
      expect(scene.solids?.filter(part=>part.name.startsWith('Направляющие BLUM'))).toHaveLength(12);
      const drawerParts=new Set(scene.motions?.flatMap(motion=>motion.kind==='drawer'?motion.tracks.flatMap(track=>track.partIds):[]));
      expect(scene.panels.filter(part=>drawerParts.has(part.id)&&part.role==='loose').map(part=>part.materialId))
        .toEqual(Array(10).fill('board-plain-white-15'));
      expect(result.spec.modules[0]).toMatchObject({width:1100,height:520,depth:430,y:800,hanging:{family:'camar'}});
    }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
  });

  it('предлагает недостающую ширину по почти фронтальной пропорции и сохраняет выбранные признаки',()=>{
    const profileLayout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],
      blocks:[{id:'unit',kind:'cabinet',name:'Консоль',bbox:[100,350,900,650],faces:[{kind:'drawer',count:2,repeat:'x',bbox:[100,350,900,650]}],
        profiledFront:{image:1,regions:[[0,0,480,290]],facadeQuad:[[0,100],[400,100],[400,200],[0,200]],features:profile}}]};
    const draft=prepareCaseworkDimensions(profileLayout,'Оцени размеры. Высота корпуса 250 мм. Глубина корпуса 340 мм.',emptyDimensionSources());
    expect(draft.groups[0].dimensions).toEqual([expect.objectContaining({id:'width',source:'estimated',valueMm:1000,scale:{anchorId:'height',factor:4}}),
      expect.objectContaining({id:'height',source:'user',valueMm:250}),expect.objectContaining({id:'depth',source:'user',valueMm:340})]);
    expect(draft.snapshot).toMatchObject({kind:'casework',layout:{blocks:[{profiledFront:{features:profile}}]}});
  });
});
