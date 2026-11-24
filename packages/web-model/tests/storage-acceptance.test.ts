import { expect, it } from 'vitest';
import { compileWebModel } from '../src/index.js';
import { verifiedStorageComposition } from '../src/storage-inventory.js';
import { storageAcceptance } from '../src/storage-acceptance.js';
import { buildStorageComposition } from '../src/storage-composition.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { alignStorageParameter } from '../src/storage-align.js';
import type { StepContext } from '../src/model-steps.js';
import type { SourceNote } from '../src/reference-context.js';
import type { WebTurnInput } from '../src/planner.js';

const full = (name: string, args: unknown) => ({role:'assistant' as const,tool_calls:[
  {id:'checked',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
const note = (role:SourceNote['role'], requirements:string[]):SourceNote => ({
  role,image:1,subject:'Отделка',requirements,layout:[],measured:[],uncertainty:[],
});
const makeBlock=(id:string,x:number,width:number,height:number)=>({id,name:id,x,width,height,depth:400,
  bays:[{id:'bay',name:'Отсек',width,zones:[{id:'z',name:'Хранение',height,shelves:1,front:{kind:'doors',materialId:'front-sage'}}]}]});

it('сравнивает реальный растр, исправляет отделку и заново проверяет в том же ходе', async ()=>{
  const input:WebTurnInput={text:'Повтори целевой вид',images:[{mimeType:'image/png',name:'вид.png',data:'dmlldw=='}],current:null,history:[]};
  const notes=[note('appearance',['Фасады тёмные.'])], frames:string[]=[], operations:string[]=[];
  const ctx:StepContext={session:'visual-correction',deadline:Infinity,call:async request=>{
    const op=request.forceTool!;
    operations.push(op);
    if(op==='furniture_adjust_storage') return full(op,{changes:[{action:'set',
      path:['blocks',0,'bays',0,'zones',0,'front','materialId'],value:'front-graphite'}]});
    expect(op).toBe('furniture_review_storage');
    const frame=(request.messages as {content:unknown}[]).flatMap(m=>Array.isArray(m.content)?m.content:[])
      .filter(p=>p.type==='image_url').at(-1)?.image_url.url;
    expect(frame).toMatch(/^data:image\/png;base64,/u);
    frames.push(frame);
    return full(op,{comparison:'compared',issues:frames.length===1?[{feature:'material',target:'Фасады шкафа',
      observation:'Фасады светлые.',correction:'Применить тёмный антрацит.'}]:[]});
  }};
  const result=await verifiedStorageComposition({name:'Шкаф',blocks:[makeBlock('a',0,650,900)]},
    input.text,notes,ctx,storageAcceptance(input,notes,ctx));
  expect(operations).toEqual(['furniture_review_storage','furniture_adjust_storage','furniture_review_storage']);
  expect(frames[0]).not.toBe(frames[1]);
  expect(result.spec.panels.find(p=>p.role==='front')?.materialId).toBe('front-graphite');
});

it('разделяет фактическую боковину между разновысокими корпусами и проверяет GLB до выдачи', ()=>{
  const left=makeBlock('left',0,380,1000), center={...makeBlock('center',380,360,400),sharedSides:{left:true,right:true}},
    right=makeBlock('right',740,410,650);
  const {spec}=buildStorageComposition({name:'Смежные секции',blocks:[left,center,right]});
  const {scene,glb}=compileWebModel(spec);
  const parts=scene.panels.filter(p=>p.moduleId==='center');
  expect(parts.some(p=>p.role==='side-l' || p.role==='side-r')).toBe(false);
  const shelf=parts.find(p=>p.role==='shelf')!;
  expect(shelf.max[0]-shelf.min[0]).toBe(360);
  expect(()=>compileWebModel({...spec,modules:spec.modules.map(m=>m.id==='right'?{...m,x:800}:m)})).toThrow(/опора/u);
  expect(()=>verifyGlbParts(glb.subarray(0,-4),scene)).toThrow(/GLB/u);
});

it('сохраняет одну высокую дверь над независимыми внутренними уровнями и отметку её ручки',()=>{
  const {spec}=buildStorageComposition({name:'Шкаф',blocks:[{id:'tall',name:'Высокий шкаф',width:650,height:1800,depth:430,
    bays:[{id:'bay',name:'Отделение',width:650,front:{kind:'doors',pull:{kind:'edge',length:700,bottomOffset:150}},
      zones:[{id:'lower',name:'Нижний уровень',height:1400},{id:'upper',name:'Полка',height:400,shelves:1}]}]}]});
  const {scene}=compileWebModel(spec);
  const doors=scene.panels.filter(p=>p.role==='front');
  expect(doors).toHaveLength(1);
  expect(doors[0].max[1]-doors[0].min[1]).toBe(1796);
  const handle=scene.solids?.find(s=>s.role==='handle');
  expect(handle?.min[1]).toBe(doors[0].min[1]+150);
  expect(scene.motions).toHaveLength(1);
});

it('строит полный ящик в единственном ярусе, когда он указан как общий фасад отсека',()=>{
  const {spec}=buildStorageComposition({name:'Банкетка',blocks:[{id:'bench',name:'Сиденье',width:520,height:440,depth:410,plinth:80,
    bays:[{id:'bay',name:'Хранение',width:520,front:{kind:'drawers',count:1},zones:[{id:'under',name:'Под сиденьем',height:360}]}]}]});
  const {scene}=compileWebModel(spec);
  expect(scene.motions?.filter(m=>m.kind==='drawer')).toHaveLength(1);
  expect(scene.panels.filter(p=>p.role==='drawer-front')).toHaveLength(1);
  expect(scene.motions![0].tracks[0].partIds.length).toBeGreaterThanOrEqual(6);
});

it('совмещает видимую грань с требуемой мировой отметкой через реальный пересчёт локального параметра',()=>{
  const shelf={id:'ledge',name:'Полка',width:400,depth:180,thickness:20,x:15,y:100,materialId:'board-oak'};
  const wall={id:'wall',name:'Основа',x:740,y:350,width:600,height:1200,materialId:'board-oak',shelves:[shelf]};
  const data={name:'Секция',blocks:[makeBlock('case',0,600,1350)],wallPanels:[wall]};
  alignStorageParameter(data,shelf,'y',{partId:'wall-wall-shelf-ledge/panel',axis:'y',face:'max',value:970});
  expect(shelf.y).toBe(600);
  const {scene}=compileWebModel(buildStorageComposition(data).spec);
  expect(scene.panels.find(p=>p.id==='wall-wall-shelf-ledge/panel')?.max[1]).toBe(970);
  expect(()=>alignStorageParameter(data,shelf,'depth',{partId:'wall-wall-shelf-ledge/panel',axis:'y',face:'max',value:990})).toThrow();
  expect(shelf.depth).toBe(180);
});

it('применяет буквальные коды материала и сохраняет тип открывания и марку в группах B3D',async()=>{
  const factory=makeBlock('single',0,600,800);
  const block={...factory,bays:[{id:'single',name:'Секция',width:600,zones:[
    {id:'x',name:'Выдвижная',height:800,front:{kind:'drawers',pull:{kind:'bar',length:100}}}]}]};
  const n=note('specification',['Корпус: ЛДСП EGGER U702 ST9.', 'Фасад: ЛДСП EGGER H3157 ST12.',
    'Видимые боковины и цоколь в декоре фасадов.', 'Фурнитура: BLUM. Открывание нажатием у ящика.']);
  const result=await verifiedStorageComposition({name:'Тумба',blocks:[block]},'', [n],
    {session:'literals',deadline:Infinity,call:async()=>{throw Error('Model repair should not be needed');}});
  const {scene}=compileWebModel(result.spec);
  expect(result.spec.modules[0].boardMaterial).toBe('board-egger-u702-st9-16');
  expect(scene.panels.find(p=>p.role==='drawer-front')?.materialId).toBe('board-egger-h3157-st12-16');
  expect(scene.solids?.filter(s=>s.role==='handle')??[]).toEqual([]);
  expect(scene.groups?.some(g=>g.properties?.PERO_HARDWARE_BRAND==='BLUM' && g.properties?.PERO_OPENING_METHOD==='Открывание нажатием')).toBe(true);
});
