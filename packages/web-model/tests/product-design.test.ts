import {expect, it, vi} from 'vitest';
import sharp from 'sharp';
import {inspectProduct} from '../src/product-tools.js';
import {designProduct} from '../src/product-design.js';
import {webSpecSchema} from '../src/spec.js';
import {compileScene} from '../src/scene.js';
import type {callModel} from '../src/go.js';
const source={previous:{turns:[]},references:[],instruction:'Сделай тумбу 600 × 720 × 365 мм с полкой.',signal:new AbortController().signal};
const cabinet={kind:'design',message:'Тумба',spec:{version:1,name:'Тумба',modules:[
  {id:'base',name:'Тумба',width:600,height:720,depth:365,shelves:1}
]}};
const response=(obj:unknown)=>({role:'assistant' as const,content:JSON.stringify(obj)});

it('при создании отделяет описание изделия от правки и даёт схемы фурнитуры и сетки до первого вызова',async()=>{
  const ask=vi.fn<typeof callModel>().mockResolvedValue(response(cabinet));
  await designProduct(source,ask);
  const system=String((ask.mock.calls[0][0].messages[0] as {content:string}).content);
  expect(system).not.toContain('"kind":"inspect"');
  for(const field of ['frontHandle','doorPullPositions','frontMilling','shelfGrid','insetDoors','barDiameter','boardMaterial'])
    expect(system).toContain(field);
});

it('возвращает точный контракт неверной операции и сохраняет старую сцену до ответа',async()=>{
  const previous={turns:[],spec:webSpecSchema.parse(cabinet.spec)};
  const op=(action:string,params:object)=>response({kind:'edit',message:'Ширина',operations:[{
    action,target:{kind:'module',id:'base'},params,
  }]});
  const ask=vi.fn<typeof callModel>().mockResolvedValueOnce(op('addSource',{width:640}))
    .mockResolvedValueOnce(op('translate',{dx:1,dy:0,dz:0})).mockResolvedValueOnce(op('setParameters',{width:640}));
  const answer=await designProduct({...source,previous,instruction:'Ширина 640 мм'},ask);
  expect(answer.kind).toBe('designed');
  expect(ask).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(ask.mock.calls[2][0].messages)).toContain('delta');
  expect(previous.spec.modules[0].width).toBe(600);
});

it('не выдаёт разрешённую оценку по фото за подтверждённые размеры',async()=>{
  const ask=vi.fn<typeof callModel>().mockResolvedValue(response(cabinet));
  const result=await designProduct({...source,instruction:'Размеров нет. Оцени габариты по фото.',
    references:[{page:1,labels:[],png:Buffer.of(1)}]},ask);
  expect(result.kind).toBe('designed');
  if(result.kind==='designed'){
    expect(result.product.checks?.modelStatus).toBe('review');
    expect(result.product.parameters?.['overall.width'].source).toBe('assumed');
    expect(result.summary.join(' ')).toMatch(/оценк/iu);
    ask.mockResolvedValueOnce(response({kind:'edit',message:'Добавил вторую полку',
      operations:[{action:'setParameters',target:{kind:'module',id:'base'},params:{shelves:2}}]}));
    const updated=await designProduct({...source,previous:result.product,instruction:'Добавь полку.'},ask);
    if(updated.kind!=='designed')throw Error('Не выполнена правка');
    expect(updated.product.parameters?.['overall.width']).toEqual(result.product.parameters?.['overall.width']);
  }
});

it.each(['Определи размеры по подписям на чертеже','Оценку не разрешаю. Определи габариты по фото.',
  'Не оценивай размеры по фото.','Не нужно прикидывать размеры. Если данных нет, задай вопрос.'])(
  'без явного согласия спрашивает замеры для «%s»',async instruction=>{
    const ask=vi.fn<typeof callModel>().mockResolvedValue(response(cabinet));
    const result=await designProduct({...source,instruction,references:[{page:1,labels:[],png:Buffer.of(1)}]},ask);
    expect(result.kind).toBe('clarify');
  });

it('исправляет ошибку параметра операции без потери исходной конструкции',async()=>{
  const spec=webSpecSchema.parse(cabinet.spec);
  const edit=(width:number)=>response({kind:'edit',message:'Ширина',operations:[
    {action:'setParameters',target:{kind:'module',id:'base'},params:{width}},
  ]});
  const ask=vi.fn<typeof callModel>().mockResolvedValueOnce(edit(-1)).mockResolvedValueOnce(edit(720));
  const result=await designProduct({...source,previous:{spec,turns:[]},instruction:'Ширина 720 мм'},ask);
  expect(result.kind).toBe('designed');
  expect(JSON.stringify(ask.mock.calls[1][0].messages)).toContain('width');
  expect(spec.modules[0].width).toBe(600);
});

it.each([-1,1])('сохраняет геометрию в верхнем кадре при вертикальном направлении %s',async sign=>{
  const answer=await inspectProduct({kind:'view',direction:[0,sign,0]},webSpecSchema.parse(cabinet.spec));
  const content=answer as {text?:string;image_url?:{url:string}}[];
  const bytes=Buffer.from(content[1].image_url!.url.split(',')[1],'base64');
  const raw=await sharp(bytes).extract({left:0,top:0,width:540,height:540}).raw().toBuffer();
  expect(raw.filter(n=>n<200).length).toBeGreaterThan(1000);
  expect(content[0].text).toMatch(/верхн|сверху/iu);
});

it('показывает модели габариты, контрольный вид и изменяет только выбранную панель',async()=>{
  const spec=webSpecSchema.parse({name:'Две полки',version:1,panels:['top','lower'].map((id,i)=>({
    id,name:'Полка',role:'shelf',plane:'xz',uSize:550,vSize:300,thickness:18,materialId:'board-oak',y:i*230,
  }))});
  const original=compileScene(spec);
  const [a,b]=original.panels.map(p=>p.id);
  const ask=vi.fn<typeof callModel>().mockResolvedValueOnce(response({kind:'inspect',query:{id:a,detail:true}}))
    .mockResolvedValueOnce(response({kind:'measure',a,b})).mockResolvedValueOnce(response({kind:'view',direction:[1,1,-1]}))
    .mockResolvedValueOnce(response({kind:'edit',message:'Скруглил угол',operations:[{
      action:'treatCorners',target:{kind:'part',id:a},params:{treatment:'round',corners:['bottom-left'],size:20},
    }]}));
  const result=await designProduct({...source,previous:{turns:[],spec},instruction:'Скругли один угол нижней полки на 20 мм.'},ask);
  expect(result.kind).toBe('designed');
  if(result.kind!=='designed')throw Error('Нет результата');
  expect(result.scene.panels.find(p=>p.id===b)).toEqual(original.panels[1]);
  expect(result.scene.panels.find(p=>p.id===a)?.contours?.[0].some(c=>c.type==='arc')).toBe(true);
  const last=JSON.stringify(ask.mock.calls.at(-1)?.[0].messages);
  expect(last).toContain(JSON.stringify('"gapMm":212').slice(1,-1));
  expect(last).toContain('data:image/');
  expect(spec.objectEdits).toBeUndefined();
});

it('не принимает полную замену изделия вместо правки и не повторяет одинаковый запрос инструмента',async()=>{
  const previous={turns:[],spec:webSpecSchema.parse(cabinet.spec)};
  const ask=vi.fn<typeof callModel>().mockResolvedValue(response(cabinet));
  await expect(designProduct({...source,previous,instruction:'Добавить полку'},ask)).rejects.toMatchObject({code:'MODEL_INVALID'});
  const repeat=vi.fn<typeof callModel>().mockResolvedValue(response({kind:'inspect',query:{}}));
  await expect(designProduct({...source,previous,instruction:'Добавить полку'},repeat)).rejects.toMatchObject({code:'MODEL_INVALID'});
  expect(repeat.mock.calls.length).toBeLessThan(5);
});
it('при ошибке схемы возвращает точный путь и сохраняет исходное задание в следующем запросе',async()=>{
  const broken=structuredClone(cabinet);
  broken.spec.modules[0].shelves=-1;
  const ask=vi.fn<typeof callModel>().mockResolvedValueOnce(response(broken)).mockResolvedValueOnce(response(cabinet));
  const result=await designProduct(source,ask);
  expect(result.kind).toBe('designed');
  const second=ask.mock.calls[1][0];
  expect(JSON.stringify(second.messages)).toContain('spec.modules.0.shelves');
  expect(JSON.stringify(second.messages)).toContain(source.instruction);
  expect(second.session).toBe(ask.mock.calls[0][0].session);
});

it('не продолжает автоматически после ограничения подписки',async()=>{
  const error=Object.assign(new Error('Лимит'),{code:'PROVIDER_RATE_LIMIT'});
  const ask=vi.fn<typeof callModel>().mockRejectedValue(error);
  await expect(designProduct(source,ask)).rejects.toBe(error);
  expect(ask).toHaveBeenCalledTimes(1);
});
