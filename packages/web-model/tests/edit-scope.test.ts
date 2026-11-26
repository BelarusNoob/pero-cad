import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileScene } from '../src/scene.js';
import { planWebTurn, type WebTurnInput } from '../src/planner.js';
import { material, webSpecSchema } from '../src/spec.js';

const fixture = (n=10) => webSpecSchema.parse({version:1,name:'Панели в прихожей',
  panels:Array.from({length:n},(_,index)=>({
    id:'panel-'+(index+1),name:'Панель '+(index+1),plane:'xy',uSize:200,vSize:250,thickness:16,x:index*240,
    materialId:'board-oak',
  })),
});
const move = (id:string, delta:number, request?:number) => ({action:'translate',target:{kind:'part',id},params:{delta:[0,0,delta]},request});
const color = (id:string, request?:number) => ({action:'setMaterial',target:{kind:'part',id},params:{materialId:'board-white'},request});
const call = (name:string,args:unknown) => Response.json({choices:[{finish_reason:'tool_calls',message:{role:'assistant',
  tool_calls:[{id:'cad',type:'function',function:{name,arguments:JSON.stringify(args)}}],
}}]});
function provider(...responses: (()=>Response)[]) {
  vi.stubEnv('OPENCODE_GO_API_KEY','fixture');
  const payloads: {tools: {function:{name:string}}[];messages:unknown[]}[]=[];
  vi.stubGlobal('fetch',async (_url:unknown,init:RequestInit) => {
    payloads.push(JSON.parse(String(init.body)));
    return responses[Math.min(payloads.length-1,responses.length-1)]();
  });
  return payloads;
}
const request = (text:string,current=fixture()):WebTurnInput => ({current,text,history:[],images:[],sessionId:'scoped-objects'});
const inputPicture={name:'detail.png',mimeType:'image/png' as const,
  data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n5sAAAAASUVORK5CYII='};
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

describe('Штатная локальная правка объектов',()=>{
  it('не меняет детали из накопленных пожеланий при работе по локальному фото',async()=>{
    const scene=fixture(3);
    const calls=provider(()=>call('furniture_edit_objects',{operations:[move('panel-1',20)]}));
    const result=await planWebTurn({...request('Смести panel-1 на 20 мм по Z как на фото.',scene),images:[inputPicture],
      history:[{role:'user',text:'Перекрась все панели в белый цвет как на фото.'}]});
    if(result.kind!=='propose')throw Error(result.text);
    expect(calls).toHaveLength(1);
    const before=compileScene(scene),after=compileScene(result.spec);
    expect(after.panels.slice(1)).toEqual(before.panels.slice(1));
    expect(after.panels[0].min[2]).toBe(20);
    expect(after.panels[0].materialId).toBe('board-oak');
    expect(result.text.split('\n')).toEqual(['Выполнено 1 изменение.','1. Панель 1 — смещение по X, Y, Z на 0 / 0 / 20 мм.']);
  });

  it('возвращает одну строку для пачки одинаковых деталей и следующие строки по просьбам пользователя',async()=>{
    const same=Array.from({length:8},(_,i)=>'panel-'+(i+1));
    provider(()=>call('furniture_edit_selection',{changes:[
      {kind:'panel',ids:same,action:'translate',params:{delta:[0,0,27]},request:1},
      {kind:'panel',ids:['panel-9'],action:'setMaterial',params:{materialId:'board-white'},request:2},
    ]}));
    const initial=request('1. Смести '+same.join(', ')+' на 27 мм.\n2. Перекрась panel-9 в белый цвет.');
    const result=await planWebTurn(initial);
    if(result.kind!=='propose')throw Error(result.text);
    expect(result.text.split('\n')).toHaveLength(3);
    expect(result.text).toContain('1. Выбранные детали (8 шт.)');
    expect(result.text).toMatch(/2\. Панель 9 — назначен материал/u);
    const scene=compileScene(result.spec);
    expect(scene.panels.slice(0,8).every(panel=>panel.min[2]===27)).toBe(true);
    expect(scene.panels[8].materialId).toBe('board-white');
    expect(scene.panels[9]).toEqual(compileScene(initial.current!).panels[9]);
  });

  it('сохраняет больше шести пронумерованных просьб и проверяет, что цель относится к своему номеру',async()=>{
    const ids=Array.from({length:8},(_,i)=>'panel-'+(i+1));
    provider(()=>call('furniture_edit_objects',{operations:ids.map((id,index)=>move(id,20+index,index+1))}));
    const result=await planWebTurn(request(ids.map((id,i)=>i+1+'. Смести '+id+' на '+(20+i)+' мм.').join(' ')));
    if(result.kind!=='propose')throw Error(result.text);
    expect(result.text.split('\n')).toHaveLength(9);
    expect(result.text.split('\n')[8]).toMatch(/^8\. Панель 8/u);
  });

  it('проверяет все пункты и перезапускает только исправление ещё не опубликованной транзакции',async()=>{
    const calls=provider(
      ()=>call('furniture_edit_objects',{operations:[move('panel-1',25,1)]}),
      ()=>call('furniture_edit_objects',{operations:[move('panel-1',25,1),color('panel-2',2)]}),
    );
    const initial=request('1. Смести panel-1 на 25 мм.\n2. Перекрась panel-2 в белый цвет.');
    const base=structuredClone(initial.current);
    const result=await planWebTurn(initial);
    if(result.kind!=='propose')throw Error(result.text);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1].messages)).toContain('Пункт 2 не выполнен');
    expect(initial.current).toEqual(base);
    expect(result.text.split('\n')).toHaveLength(3);
    expect(compileScene(result.spec).panels[0].min[2]).toBe(25);
  });

  it('перепроверяет весь выбранный набор и исключает незапрошенный материал даже после открытия инструментария',async()=>{
    const calls=provider(
      ()=>call('furniture_operations',{toolset:'construction'}),
      ()=>call('furniture_apply',{replaceGeometry:true,text:'Заменён проект',panels:[]}),
      ()=>call('furniture_edit_objects',{operations:[move('panel-1',25),color('panel-3')]}),
      ()=>call('furniture_edit_objects',{operations:[move('panel-1',25),move('panel-2',25)]}),
    );
    const result=await planWebTurn(request('Смести panel-1 и panel-2 на 25 мм.'));
    if(result.kind!=='propose')throw Error(result.text);
    expect(calls).toHaveLength(4);
    expect(calls[1].tools.map(({function:tool})=>tool.name)).not.toContain('furniture_apply');
    expect(compileScene(result.spec).panels[2].materialId).toBe('board-oak');
    expect(result.text).toContain('2 шт.');
  });

  it('не публикует неполную правку, даже когда все полученные команды синтаксически корректны',async()=>{
    const calls=provider(()=>call('furniture_edit_objects',{operations:[move('panel-1',25,1)]}));
    const initial=request('1. Смести panel-1.\n2. Перекрась panel-2.');
    await expect(planWebTurn(initial)).rejects.toThrow(/Пункт 2 не выполнен/u);
    expect(calls).toHaveLength(3);
    expect(initial.current?.objectEdits).toBeUndefined();
  });

  it('отчёт не включает уже установленный материал и не сохраняет лишнюю операцию для него',async()=>{
    provider(()=>call('furniture_edit_objects',{operations:[move('panel-1',25,1),{
      action:'setMaterial',target:{kind:'part',id:'panel-2'},params:{materialId:'board-oak'},request:2,
    }]}));
    const result=await planWebTurn(request('1. Смести panel-1 на 25 мм.\n2. Назначь panel-2 материал board-oak.'));
    if(result.kind!=='propose')throw Error(result.text);
    expect(result.text.split('\n')).toHaveLength(2);
    expect(result.text).toContain('Выполнено 1 изменение.');
    expect(result.spec.objectEdits?.map(operation=>operation.action)).toEqual(['translate']);
  });

  it('точный повтор исходного цвета не создаёт новой отделки, редакции и строки отчёта',async()=>{
    const color=material('board-oak').color;
    const calls=provider(()=>call('furniture_edit_objects',{operations:[{
      action:'setAppearance',target:{kind:'part',id:'panel-1'},params:{color:color.toUpperCase()},
    }]}));
    const result=await planWebTurn(request('Перекрась panel-1 в '+color+'.'));
    expect(calls).toHaveLength(1);
    expect(result).toEqual({kind:'answer',text:'В модели уже установлены указанные параметры.'});
  });

  it('меняет только запрошенные поверхности и оставляет корпус под фасадом прежним',async()=>{
    const current=webSpecSchema.parse({version:1,name:'Корпус',modules:[
      {id:'case',name:'Корпус',width:600,height:720,depth:380,doors:1,boardMaterial:'board-oak',frontMaterial:'front-oak'},
    ]});
    const original=compileScene(current),front=original.panels.find(part=>part.role==='front')!;
    const calls=provider(
      ()=>call('furniture_edit_objects',{operations:[{...color('case'),target:{kind:'module',id:'case'}}]}),
      ()=>call('furniture_edit_objects',{operations:[color(front.id)]}),
    );
    const result=await planWebTurn(request('Поменяй материал фасада на board-white.',current));
    if(result.kind!=='propose')throw Error(result.text);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1].messages)).toContain('затрагивает другие поверхности');
    const after=compileScene(result.spec);
    expect(after.panels.find(part=>part.id===front.id)?.materialId).toBe('board-white');
    expect(after.panels.filter(part=>part.id!==front.id)).toEqual(original.panels.filter(part=>part.id!==front.id));
  });

  it('двигает ручку со связанной присадкой и сохраняет материал основания и остальные отверстия',async()=>{
    const current=webSpecSchema.parse({version:1,name:'Присадка',groups:[{id:'pull',name:'Ручка'}],panels:[{
      id:'host',name:'Основание',plane:'xy',uSize:250,vSize:160,thickness:18,materialId:'board-oak',
      holes:[{center:[50,70],face:'max',diameter:5,depth:18},{center:[130,75],face:'max',diameter:4,depth:16}],
    }],solids:[
      {id:'grip',name:'Ручка',groupId:'pull',role:'handle',materialId:'metal-brass',x:50,y:70,z:18,
        geometry:{kind:'revolution',bottomRadius:3,topRadius:3,height:12}},
      {id:'bolt',name:'Винт',materialId:'metal-brass',x:50,y:70,z:-1,
        geometry:{kind:'revolution',bottomRadius:2,topRadius:2,height:21}},
    ]});
    provider(()=>call('furniture_edit_objects',{operations:[
      {action:'relocateMount',target:{kind:'group',id:'pull'},params:{host:'host/panel',holeIndices:[0],deltaUV:[20,15],
        fasteners:[{kind:'part',id:'bolt/solid'}]}},
    ]}));
    const result=await planWebTurn(request('Смести ручку pull вместе с присадкой. Материал основания сохрани.',current));
    if(result.kind!=='propose')throw Error(result.text);
    const before=compileScene(current),after=compileScene(result.spec);
    expect(after.panels[0].holes.map(hole=>hole.center)).toEqual([[70,85],[130,75]]);
    expect(after.panels[0].holes[1]).toEqual(before.panels[0].holes[1]);
    expect(after.panels[0].materialId).toBe(before.panels[0].materialId);
    expect(after.solids?.map(solid=>solid.frame.origin.slice(0,2))).toEqual([[70,85],[70,85]]);
    expect(result.text).toMatch(/Выполнено 1 изменение\./u);
  });

  it('сохраняет явно разрешённый полный редизайн',async()=>{
    const fresh=fixture(2).panels[1];
    const calls=provider(()=>call('furniture_apply',{replaceGeometry:true,name:'Новый проект',panels:[fresh],text:'Построена новая панель.'}));
    const result=await planWebTurn(request('Создай новый проект с одной панелью.'));
    if(result.kind!=='propose')throw Error(result.text);
    expect(calls).toHaveLength(1);
    expect(result.spec.name).toBe('Новый проект');
    expect(result.spec.panels.map(panel=>panel.id)).toEqual([fresh.id]);
  });
});
