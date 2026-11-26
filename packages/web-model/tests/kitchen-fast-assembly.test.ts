import { describe, expect, it } from 'vitest';
import { extendObservedIsland, kitchenFastAssemblySchema, fitFastKitchenPacket, fitObservedLowerFrontage,
  retainObservedCooktop } from '../src/kitchen-fast-assembly.js';
import { assembleKitchenObservation, decodeKitchenObservationLists, kitchenPhotoObservationSchema, kitchenPhotoRepairSchema, reviseKitchenObservation } from '../src/kitchen-photo-observation.js';
import { planKitchen } from '../src/kitchen-generation.js';
import type { ModelCall } from '../src/go.js';
import { compileScene } from '../src/scene.js';
import type { SourceNote } from '../src/reference-context.js';

const notes:SourceNote[]=[{image:3,role:'specification',subject:'Кухня',layout:[],measured:[],uncertainty:[],
  requirements:['Всего 4 выдвижных ящика.','Высокая выдвижная колонна 350 мм.','Верхние фасады: стекло графит.',
    'Рамочные фасады нижнего яруса.','Выдвижная секция под кофемашину.','Подъёмный фасад.']}];

function raw(){
  return {
    layout:{name:'Кухня',room:{estimated:true},plans:[
      {id:'low',name:'Ряд под окном',kind:'lower',purpose:'Мойка и обычные ящики',
        placement:{type:'wall',wall:'left',corner:{withRun:'tall'}}},
      {id:'tall',name:'Ряд пеналов',kind:'tall',height:2100,purpose:'Отдельные приборы и высокая колонна',
        placement:{type:'wall',wall:'back'}},
      {id:'upper',name:'Остекление',kind:'upper',height:450,purpose:'Стеклянные фасады',
        placement:{type:'above',aboveRun:'tall',align:'front'}},
      {id:'island',name:'Отдельный остров',kind:'island',depth:800,purpose:'Варочная панель и глухая наружная сторона',
        placement:{type:'island',parallelTo:'low'}},
    ]},
    runs:[
      {runId:'low',worktop:{materialId:'worktop-quartz-travertine-light-20'},sill:{start:220,width:800,depth:210},
        modules:[{id:'sink',name:'Мойка',kind:'sink',width:700},{id:'drawers',name:'Четыре ящика',kind:'drawers',drawers:4,width:1100}]},
      {runId:'tall',modules:[
        {id:'pull',name:'Карго',kind:'pullout',width:350},
        {id:'oven',name:'Духовка и СВЧ',kind:'open',width:800,zones:[
          {id:'lower',name:'Нижнее хранение',kind:'doors',height:800},
          {id:'oven',name:'Духовка',kind:'appliance',height:650,equipment:{kind:'oven'}},
          {id:'micro',name:'СВЧ',kind:'appliance',height:650,equipment:{kind:'microwave'}},
        ]},
        {id:'coffee',name:'Закрытое хранение и кофемашина',kind:'open',width:800,zones:[
          {id:'base',name:'Нижняя дверца',kind:'doors',height:950},
          {id:'coffee',name:'Выкатная кофемашина',kind:'appliance',height:700,equipment:{kind:'coffee-machine',slideOut:true}},
          {id:'lift',name:'Подъёмная дверь',kind:'doors',height:450,front:'lift'},
        ]},
      ]},
      {runId:'upper',modules:[{id:'glazed',name:'Три витрины',kind:'doors',width:1950,doors:3,front:'glass',glass:'graphite',lightingK:3000}]},
      {runId:'island',worktop:{materialId:'worktop-quartz-travertine-light-20'},outer:{side:'back',materialId:'worktop-quartz-travertine-light-20'},
        modules:[{id:'hob',name:'Остров варочная',kind:'open',width:1200,equipment:{kind:'cooktop'}}]},
    ],
  };
}

describe('единая параметрическая схема кухни по назначенным видам',()=>{
  it('строит ряд под окном, остекление, технику и отдельные плиты из одного проверяемого ответа',()=>{
    const result=fitFastKitchenPacket(kitchenFastAssemblySchema.parse(raw()),'Собери кухню.',notes);
    expect(result.overview.plans.map(plan=>plan.length)).toEqual([1800,1950,1950,1200]);
    const scene=compileScene(result.built.spec);
    expect(scene.panels.filter(part=>part.role==='drawer-front')).toHaveLength(4);
    expect(scene.panels.some(part=>part.name==='Подоконник')).toBe(true);
    expect(scene.panels.filter(part=>part.role==='fixed-fascia'&&part.name.startsWith('Остров'))).toHaveLength(1);
    expect(scene.solids.filter(part=>part.role==='appliance-envelope').some(part=>/кофе/iu.test(part.name))).toBe(true);
    expect(scene.materials.some(material=>material.id==='front-glass-graphite-6')).toBe(true);
  });
  it('сохраняет точный перечень и не публикует схему, которая потеряла ряд или подписанные ящики',()=>{
    const missing=raw(); missing.runs=missing.runs.slice(1);
    expect(()=>fitFastKitchenPacket(kitchenFastAssemblySchema.parse(missing),'',notes)).toThrow('один состав');
    const wrong=raw(); wrong.runs[0].modules[1].drawers=3;
    expect(()=>fitFastKitchenPacket(kitchenFastAssemblySchema.parse(wrong),'',notes)).toThrow('выдвижных ящиков — 4');
  });
  it('не просит модель вычислять миллиметры, суммы и угловой стык по перспективному снимку',()=>{
    const candidate=raw();
    const observed=kitchenPhotoObservationSchema.parse({
      name:candidate.layout.name,rows:candidate.layout.plans.map(({id,name,kind,placement})=>{
        const run=candidate.runs.find(row=>row.runId===id)!;
        const { corner:_,align:__,...anchor }=placement;
        return {id,name,kind,placement:anchor,outer:run.outer?.side,
          modules:run.modules.map(({width:_,lightingK:__,zones,...module})=>({...module,
            ...(zones&&{zones:zones.map(({height,...zone})=>({...zone,relativeHeight:height}))})})),
        };
      }),
    });
    const full=fitFastKitchenPacket(assembleKitchenObservation(observed,'Собери кухню. Подоконник — кварцевый агломерат.',notes),'',notes);
    const scene=compileScene(full.built.spec);
    expect(full.rows.find(row=>row.runId==='tall')!.modules.find(item=>item.kind==='pullout')?.width).toBe(350);
    expect(scene.panels.filter(part=>part.role==='drawer-front')).toHaveLength(4);
    expect(scene.panels.some(part=>part.name==='Подоконник')).toBe(true);
    expect(scene.solids.some(part=>/кофе/iu.test(part.name))).toBe(true);
  });
  it('ограничивает повторную визуальную правку выбранным рядом и типом замечания',()=>{
    const source=kitchenPhotoObservationSchema.parse({name:'Кухня',rows:[
      {id:'lower',name:'Мойка под окном',kind:'lower',placement:{type:'wall',wall:'left'},
        modules:[{id:'sink',name:'Мойка',kind:'sink'}]},
      {id:'upper',name:'Верхний ряд',kind:'upper',placement:{type:'above',aboveRun:'lower'},
        modules:[{id:'glass',name:'Витрина',kind:'doors',front:'glass'}]},
    ]});
    const issues=[{runId:'upper',scope:'row' as const,instruction:'Материал фасада'}];
    const altered=reviseKitchenObservation(source,kitchenPhotoRepairSchema.parse({rows:[{id:'upper',finish:'oak-veneer',
      placement:{type:'wall',wall:'right'}}]}),issues);
    expect(altered.rows[0]).toEqual(source.rows[0]);
    expect(altered.rows[1].finish).toBe('oak-veneer');
    expect(altered.rows[1].placement).toEqual(source.rows[1].placement);
    expect(()=>reviseKitchenObservation(source,kitchenPhotoRepairSchema.parse({rows:[
      {id:'upper',placement:{type:'wall',wall:'right'}},
    ]}),issues)).toThrow('Не получено уточнение');
  });
  it('снимает вложенное JSON-экранирование списка, сохраняя проверку смысловой схемы',()=>{
    const module={id:'sink',name:'Мойка',kind:'sink'};
    const row={id:'lower',name:'Нижний ряд',kind:'lower',modules:JSON.stringify([module])};
    expect(kitchenPhotoObservationSchema.parse(decodeKitchenObservationLists({name:'Кухня',rows:JSON.stringify([row])})).rows[0].modules)
      .toEqual([module]);
    expect(()=>kitchenPhotoObservationSchema.parse(decodeKitchenObservationLists({name:'Кухня',rows:JSON.stringify([{...row,kind:'appliance'}])})))
      .toThrow('Invalid enum value');
  });
  it('строит каждое наблюдаемое видимое поле и сохраняет технику и движение',()=>{
    const source=kitchenFastAssemblySchema.parse(raw());
    const lower=source.runs.find(r=>r.runId==='low')!;
    lower.modules=[
      {id:'draw-left',name:'Два ящика',kind:'drawers',width:500,drawers:2},
      {id:'sink',name:'Мойка',kind:'sink',width:600},
      {id:'draw-right',name:'Два соседних ящика',kind:'drawers',width:500,drawers:2},
      {id:'trash',name:'Выдвижной мусорный блок',kind:'pullout',width:500},
    ];
    expect(fitObservedLowerFrontage(lower,[
      {type:'drawer-stack',drawers:2},{type:'drawer-stack',drawers:2},{type:'door'},{type:'door'},
      {type:'door'},{type:'door'},
    ])).toBe(true);
    expect(lower.modules.slice(0,2).map(module=>module.id)).toEqual(['draw-left','draw-right']);
    expect(lower.modules.find(module=>module.id==='sink')?.doors).toBe(2);
    const island=source.runs.find(run=>run.runId==='island')!;
    expect(extendObservedIsland(island,3)).toBe(true);
    expect(island.modules.map(module=>[module.kind,module.width])).toEqual([['open',1200],['open',600]]);
    const staged=compileScene(fitFastKitchenPacket(source,'Собери кухню.',notes).built.spec);
    expect(staged.panels.filter(part=>part.role==='drawer-front')).toHaveLength(4);
    expect(staged.panels.filter(part=>part.role==='front'&&part.moduleId.startsWith('low-'))).toHaveLength(4);
    expect(staged.solids.some(part=>part.role==='appliance-envelope'&&/вароч/iu.test(part.name))).toBe(true);
  });
  it('сохраняет подтверждённую варочную панель при уточнении наружной отделки острова',()=>{
    const original=kitchenFastAssemblySchema.parse(raw()).runs.find(row=>row.runId==='island')!;
    const renamed={...original,modules:original.modules.map(module=>({...module,id:'renamed',equipment:undefined}))};
    retainObservedCooktop(renamed,original);
    expect(renamed.modules[0]).toMatchObject({id:'renamed',equipment:{kind:'cooktop'}});
    const occupied={...original,modules:original.modules.map(module=>({...module,kind:'drawers' as const,drawers:2,equipment:undefined}))};
    retainObservedCooktop(occupied,original);
    expect(occupied.modules).toEqual(original.modules);
  });
  it('после двух неконвергентных чтений просит уточнение вместо старого многоэтапного построения',async()=>{
    const selected=[];
    const call=async(request:ModelCall)=>{
      selected.push(request.outputValidator?.operation??request.forceTool);
      if(request.jsonObject)return {role:'assistant' as const,content:JSON.stringify({name:'Кухня',rows:[]})};
      return {role:'assistant' as const,tool_calls:[{id:'response',type:'function' as const,
        function:{name:request.forceTool!,arguments:JSON.stringify({name:'Кухня',rows:[]})}}]};
    };
    const pictures=Array.from({length:3},(_,i)=>({name:`source-${i+1}.png`,mimeType:'image/png' as const,data:'AA=='}));
    const result=await planKitchen({text:'Кухня. 1 — рендер. 2 — целевой вид. 3 фото — ТЗ.',history:[],current:null,images:pictures},
      notes,{session:'isolated-observation',deadline:Infinity,call});
    expect(result.kind).toBe('clarify');
    expect(selected).toEqual(['furniture_observe_kitchen','furniture_observe_kitchen']);
  });
});
