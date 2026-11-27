import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { extendObservedIsland, kitchenFastAssemblySchema, fitDrawnIsland, fitFastKitchenPacket, fitObservedLowerFrontage,
  retainObservedCooktop } from '../src/kitchen-fast-assembly.js';
import { verifyKitchenCargo } from '../src/kitchen-cargo.js';
import { verifiedClippedCardMargin, withVerifiedKitchenCardHeading } from '../src/kitchen-card-heading.js';
import type { OcrWord } from '../src/local-ocr.js';
import { assembleKitchenObservation, completeObservedKitchenPlacement, decodeKitchenObservationLists, kitchenPhotoObservationSchema,
  kitchenPhotoRepairSchema, measuredKitchenFactsSchema, measuredKitchenObservation, measuredKitchenRequirementsCovered, reconcileDrawnKitchen, reviseKitchenObservation,
  type MeasuredKitchenAnchors } from '../src/kitchen-photo-observation.js';
import { planKitchen } from '../src/kitchen-generation.js';
import type { ModelCall } from '../src/go.js';
import { compileScene } from '../src/scene.js';
import { estimateScene } from '../src/estimate.js';
import { makeGlb } from '../src/glb.js';
import { reviewBuiltArtifact } from '../src/review-built-artifact.js';
import { isConfirmedShowcaseReminder, isConfirmedTallStockReminder } from '../src/kitchen-review-facts.js';
import { kitchenTallFrontInventory, signedTallKitchenFrontStock, verifyTallKitchenFrontStock } from '../src/kitchen-tall-front-stock.js';
import { verifyGlbParts } from '../src/verify-glb.js';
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
  const anchors:MeasuredKitchenAnchors={corner:'right',target:3,glazing:[[111,100],[740,154],[748,257],[119,219]],
    panes:4,upper:'microwave',islandMeasured:true};

  it('подтверждает нечитабельный заголовок карты по OCR и сохраняет неопределённость в строках комплектации',()=>{
    const card:SourceNote={...notes[0],subject:'[...]',needsOriginal:true,transcribed:true,
      requirements:['[...]','Нижний ярус: 4 выдвижных ящика.','Колонна карго шириной 425 мм.']};
    const lines=['И','МАТЕРИАЛЫ И ИСПОЛНЕНИЕ','Нижний ярус'];
    const complete=withVerifiedKitchenCardHeading(card,lines);
    expect(complete.needsOriginal).toBeUndefined();
    expect(complete.requirements).toEqual(['МАТЕРИАЛЫ И ИСПОЛНЕНИЕ',...card.requirements.slice(1)]);
    const partial={...card,requirements:['[...]','ЛДСП [...] мм.',card.requirements[1]]};
    expect(withVerifiedKitchenCardHeading(partial,lines)).toBe(partial);
    expect(withVerifiedKitchenCardHeading(card,['Высота корпуса 720 мм','МАТЕРИАЛЫ И ИСПОЛНЕНИЕ'])).toBe(card);
    expect(withVerifiedKitchenCardHeading(card,['МАТЕРИАЛЫ И ИСПОЛНЕНИЕ','720 × 530 × 400 мм','Нижний ярус'])).toBe(card);
    const price={...card,requirements:[...card.requirements,'Столешница с переходом на подоконник — [...] ₽']};
    const recovered=withVerifiedKitchenCardHeading(price,lines);
    expect(recovered.needsOriginal).toBeUndefined();
    expect(recovered.uncertainty).toEqual(['Сумма из технической карточки не прочитана.']);
    expect(recovered.requirements.at(-1)).toBe(price.requirements.at(-1));
    const size={...price,requirements:[...price.requirements,'Глубина столешницы [...] мм и стоимость [...] ₽.']};
    expect(withVerifiedKitchenCardHeading(size,lines)).toBe(size);
    expect(card.needsOriginal).toBe(true);
  });

  it('отделяет обрезанный цветной край от подтверждённого заголовка и первой строки',async()=>{
    const heading='Материалы и исполнение', crop='[...] (обрезанный элемент над заголовком)';
    const original:SourceNote={...notes[0],subject:crop,transcribed:true,needsOriginal:true,
      requirements:[crop,heading,'Корпус','ЛДСП Egger','Колонна карго шириной 425 мм.']};
    const word=(text:string,line:string,top:number,height:number):OcrWord=>({text,line,left:10,top,width:50,height,rotation:0,confidence:90});
    const words=[word('И','0',0,3),word(heading,'1',20,8),word('Корпус','2',45,11)];
    const lines=words.map(item=>item.text);
    const make=(otherInk=false,offset=0)=>{
      const width=260,height=120,data=Buffer.alloc(width*height*3,255);
      const paint=(x0:number,y0:number,x1:number,y1:number,pixel:readonly number[])=>{
        for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++)data.set(pixel,3*(y*width+x));
      };
      paint(15,offset,80,offset+4,[58,151,193]);
      if(otherInk)paint(134,8,142,14,[32,32,32]);
      return sharp(data,{raw:{width,height,channels:3}}).png().toBuffer();
    };
    const clipped=await verifiedClippedCardMargin(await make(),words);
    expect(clipped).toBe(true);
    expect(withVerifiedKitchenCardHeading(original,lines)).toBe(original);
    expect(withVerifiedKitchenCardHeading(original,lines,clipped)).toMatchObject({subject:heading,requirements:original.requirements.slice(1)});
    expect(withVerifiedKitchenCardHeading(original,lines,clipped).needsOriginal).toBeUndefined();
    expect(await verifiedClippedCardMargin(await make(true),words)).toBe(false);
    expect(await verifiedClippedCardMargin(await make(),[word('16','value',8,5),...words])).toBe(false);
    expect(await verifiedClippedCardMargin(await make(false,2),words)).toBe(false);
    const incomplete={...original,requirements:[...original.requirements,'Глубина острова [...] мм.']};
    expect(withVerifiedKitchenCardHeading(incomplete,lines,clipped)).toBe(incomplete);
    expect(withVerifiedKitchenCardHeading(original,[heading,'Столешница'],clipped)).toBe(original);
  });

  it('передаёт компактные наружные поля в тот же конструктор и фиксирует подписанную ширину карго',()=>{
    const fact=measuredKitchenFactsSchema.parse({status:'seen',tall:[{doors:2},'stack','narrow',{doors:1}],island:'closed'});
    const card:SourceNote[]=[{...notes[0],requirements:['Высокая выдвижная колонна шириной 42,5 см.']}];
    const observed=measuredKitchenObservation(fact,anchors,'',card)!;
    expect(observed.rows.map(row=>row.kind)).toEqual(['lower','tall','upper','island']);
    expect(observed.rows[0].placement).toEqual({type:'wall',wall:'right'});
    expect(observed.rows[1].modules.map(part=>part.kind)).toEqual(['doors','appliance','pullout','doors']);
    expect(observed.rows[2].modules).toHaveLength(4);
    expect(observed.rows[3].outer).toBe('back');
    const {spec}=fitFastKitchenPacket(assembleKitchenObservation(observed,'',card),'',card).built;
    const scene=compileScene(spec);
    expect(()=>verifyKitchenCargo(spec,scene,425)).not.toThrow();
    expect(scene.solids?.filter(part=>part.id.endsWith('-device-box/solid'))).toHaveLength(2);
  });

  it('сохраняет отсутствие острова и передаёт неподтверждённую или иную схему обычному чтению',()=>{
    const fact={status:'seen' as const,tall:[{doors:1},'stack' as const],island:'absent' as const};
    const source=measuredKitchenObservation(fact,{...anchors,islandMeasured:false},'',[])!;
    const {spec}=fitFastKitchenPacket(assembleKitchenObservation(source,'',[]),'',[]).built;
    expect(spec.modules.some(module=>module.kitchenRow?.kind==='island')).toBe(false);
    expect(measuredKitchenObservation(fact,anchors,'',[])).toBeUndefined();
    expect(measuredKitchenObservation({status:'other'},anchors,'',notes)).toBeUndefined();
    expect(measuredKitchenObservation({...fact,island:'closed',tall:['stack','stack']},anchors,'',notes)).toBeUndefined();
    expect(measuredKitchenObservation({...fact,island:'closed',tall:['narrow','stack','narrow']},anchors,'',notes)).toBeUndefined();
    const doors=measuredKitchenObservation({...fact,island:{doors:3}},anchors,'',[])!.rows.at(-1)!;
    expect(doors.outer).toBeUndefined();
    expect(doors.modules[0].doors).toBe(3);
    expect(measuredKitchenRequirementsCovered('В пенал встроить холодильник.',[])).toBe(false);
    expect(measuredKitchenRequirementsCovered('Вторую мойку поставь на остров.',[])).toBe(false);
    expect(measuredKitchenRequirementsCovered('Сделай кухню без мойки.',[])).toBe(false);
    expect(measuredKitchenRequirementsCovered('Фасад без холодильника.',notes)).toBe(true);
    expect(measuredKitchenRequirementsCovered('Собери по карточке.',[{...notes[0],requirements:['Отсек под ПММ.']}])).toBe(false);

    const fridge=kitchenPhotoObservationSchema.parse({name:'Кухня без острова',rows:[
      {id:'front',name:'Стеновой ряд',kind:'tall',placement:{type:'wall',wall:'back'},modules:[
        {id:'cold',name:'Холодильник',kind:'appliance',equipment:{kind:'refrigerator',exposed:true}}]},
    ]});
    const normal=compileScene(fitFastKitchenPacket(assembleKitchenObservation(fridge,'Холодильник по фото.',[]),'Холодильник по фото.',[]).built.spec);
    expect(normal.solids?.some(part=>part.role==='appliance-envelope'&&/холодильник/iu.test(part.name))).toBe(true);
  });

  it('проверяет реальные световые размеры контейнеров и сохраняет полки и ширину соседнего хранения',()=>{
    const packet=kitchenFastAssemblySchema.parse(raw());
    const low=packet.runs.find(row=>row.runId==='low')!;
    low.modules.push({id:'waste',name:'Блок мусорных вёдер',kind:'pullout',width:216,shelves:2},
      {id:'keep',name:'Шкаф с двумя полками',kind:'doors',width:430,doors:1,shelves:2});
    const brief='Выдвижной блок с 2 мусорными вёдрами.';
    const built=fitFastKitchenPacket(packet,brief,notes);
    const scene=compileScene(built.built.spec);
    const motion=scene.motions!.find(motion=>motion.id==='low-waste-carriage')!;
    const trays=scene.panels.filter(part=>part.role==='shelf'&&part.moduleId==='low-waste');
    const bins=scene.solids?.filter(part=>part.role==='waste-bin')??[];
    expect(trays).toHaveLength(2);
    expect(bins).toHaveLength(2);
    expect(bins.every(bin=>motion.tracks[0].partIds.includes(bin.id)&&bin.max[1]<trays[1].min[1])).toBe(true);
    expect(built.built.spec.modules.find(module=>module.id==='low-keep')).toMatchObject({width:430,shelves:2,doors:1});
    low.modules.find(m=>m.id==='waste')!.width=165;
    expect(()=>fitFastKitchenPacket(packet,brief,notes)).toThrow('свободный нижний отсек');
    low.modules.push({id:'spare',name:'Свободный отсек',kind:'doors',width:238,doors:1});
    const reassigned=compileScene(fitFastKitchenPacket(packet,brief,notes).built.spec);
    const alternative=reassigned.motions?.find(item=>item.id==='low-spare-carriage');
    expect(reassigned.solids?.filter(part=>part.role==='waste-bin')).toHaveLength(2);
    expect(reassigned.solids?.filter(part=>part.role==='waste-bin').every(part=>alternative?.tracks[0].partIds.includes(part.id))).toBe(true);
  });

  it('распределяет подписанные контейнеры за отдельный видимый фасад внутри приблизительно сгруппированных дверей',()=>{
    const packet=kitchenFastAssemblySchema.parse(raw());
    const low=packet.runs.find(row=>row.runId==='low')!;
    low.modules.push({id:'blank',name:'Глухой шкаф',kind:'doors',width:530,doors:2,front:'frame',
      finishes:{frontMaterial:'front-enamel-ivory'}});
    const built=fitFastKitchenPacket(packet,'Выдвижной блок с 2 мусорными вёдрами.',notes);
    const slots=built.rows.find(row=>row.runId==='low')!.modules.slice(-2);
    expect(slots.map(s=>[s.id,s.kind,s.width,s.finishes?.frontMaterial])).toEqual([
      ['blank-bins','pullout',265,'front-enamel-ivory'],['blank','doors',265,'front-enamel-ivory'],
    ]);
    const scene=compileScene(built.built.spec);
    expect(scene.panels.filter(part=>slots.some(slot=>'low-'+slot.id===part.moduleId)&&part.role==='front')).toHaveLength(2);
    expect(scene.solids?.filter(part=>part.role==='waste-bin')).toHaveLength(2);
  });

  it('использует эскизное место за дверцей, сохраняя размер и отделку фасада, соседнюю полку, столешницу и приборы',()=>{
    const packet=kitchenFastAssemblySchema.parse(raw());
    packet.runs[0].modules.push({id:'bank',name:'Шкаф с двумя дверцами',kind:'open',width:410,zones:[
      {id:'base',name:'Цельный нижний фасад',kind:'doors',height:535,doors:1,shelves:4,front:'frame'},
      {id:'over',name:'Ячейка с полкой',kind:'doors',height:365,doors:1,shelves:1,front:'frame'},
    ]});
    const current=compileScene(fitFastKitchenPacket(packet,'',notes).built.spec);
    const brief='Выдвижной блок с двумя мусорными вёдрами.';
    const placed=compileScene(fitFastKitchenPacket(packet,brief,notes).built.spec);
    const protectedPanels=(scene:typeof placed)=>scene.panels.filter(part=>part.role==='countertop'||part.moduleId==='low-bank-over'||
      part.moduleId==='low-bank-base'&&part.role==='front').map(({id,min,max,materialId})=>({id,min,max,materialId}));
    expect(protectedPanels(placed)).toEqual(protectedPanels(current));
    expect(placed.solids?.filter(part=>part.role==='appliance-envelope')).toEqual(current.solids?.filter(part=>part.role==='appliance-envelope'));
    const bins=placed.solids?.filter(part=>part.role==='waste-bin')??[];
    const carrier=placed.motions?.find(motion=>motion.id==='low-bank-base-carriage');
    expect(bins).toHaveLength(2);
    expect(bins.every(bin=>carrier?.tracks[0].partIds.includes(bin.id))).toBe(true);
    expect(()=>fitFastKitchenPacket(packet,brief+' Сохрани обе существующие полки нижнего яруса.',notes)).toThrow('свободный нижний отсек');
  });

  it('при конфликте двух подписанных ширин называет оба размера до вызова модели',async()=>{
    const result=await planKitchen({text:'У пенала-карго ширина 42,5 см.',current:null,images:[],history:[]},notes,
      {session:'signed-width',deadline:Infinity,call:async()=>{throw Error('Дополнительный запрос не нужен.');}});
    expect(result.kind).toBe('clarify');
    expect(result.text).toContain('425 мм и 350 мм');
  });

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
  it('переносит назначение выдвижной колонны в имена реальных деталей и проверяет общую каретку',()=>{
    const packet=kitchenFastAssemblySchema.parse(raw());
    const column=packet.runs.find(run=>run.runId==='tall')!.modules[0];
    column.name='Высокая колонна';
    const {spec}=fitFastKitchenPacket(packet,'',notes).built;
    const scene=compileScene(spec);
    const cargo=scene.panels.filter(part=>part.moduleId==='tall-pull');
    const front=cargo.find(part=>part.role==='front')!;
    const trays=cargo.filter(part=>part.role==='shelf');
    const motion=scene.motions!.find(motion=>motion.tracks.some(track=>track.partIds.includes(front.id)))!;
    expect(cargo.every(part=>/карго/iu.test(part.name))).toBe(true);
    expect(trays).toHaveLength(4);
    expect(motion.kind).toBe('drawer');
    expect(front.materialId).toBe('front-oak-veneer-19');
    expect(()=>verifyKitchenCargo(spec,scene,350,'tall')).not.toThrow();
    const disconnected=structuredClone(scene);
    const firstTrack=disconnected.motions!.find(item=>item.id===motion.id)!.tracks[0];
    firstTrack.partIds=firstTrack.partIds.filter(id=>id!==trays[0].id);
    expect(()=>verifyKitchenCargo(spec,disconnected,350,'tall')).toThrow('общим выдвижением');
    const narrowed=structuredClone(scene);
    const right=narrowed.panels.find(part=>part.moduleId==='tall-pull'&&part.role==='side-r')!;
    right.max[0]-=10;
    expect(()=>verifyKitchenCargo(spec,narrowed,350,'tall')).toThrow('шириной 350 мм');
  });

  it('привязывает техническое карго к единственному названному пеналу с совместимым фасадом',()=>{
    const card:SourceNote[]=[{...notes[0],requirements:['Пенал-карго: ширина 425 мм.']}];
    const observation=kitchenPhotoObservationSchema.parse({name:'Кухня',rows:[
      {id:'penals',name:'Ряд пеналов',kind:'tall',modules:[
        {id:'signed',name:'Пенал-карго',kind:'doors',doors:1,front:'slab'},
        {id:'plain',name:'Высокая колонна',kind:'doors',doors:2,front:'slab'},
      ]},
    ]});
    const packet=assembleKitchenObservation(observation,'',card);
    expect(packet.runs[0].modules[0]).toMatchObject({id:'signed',kind:'pullout',width:425});
    expect(packet.runs[0].modules[1]).toEqual(assembleKitchenObservation(observation,'',[]).runs[0].modules[1]);
    const {spec}=fitFastKitchenPacket(packet,'',card).built;
    expect(()=>verifyKitchenCargo(spec,compileScene(spec),425)).not.toThrow();
    const wrong=structuredClone(observation);
    wrong.rows[0].modules[0].equipment={kind:'oven'};
    const forEquipment=assembleKitchenObservation(wrong,'',card).runs[0].modules;
    expect(forEquipment.filter(module=>module.kind==='pullout')).toEqual([expect.objectContaining({width:425})]);
    expect(forEquipment.some(module=>module.equipment?.kind==='oven')).toBe(true);
    const ambiguous=structuredClone(observation);
    ambiguous.rows[0].modules[1]={id:'second',name:'Второй пенал-карго',kind:'doors',doors:1};
    expect(()=>assembleKitchenObservation(ambiguous,'',card)).toThrow('однозначно привязать');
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
    const tower={id:'ovens',name:'Встроенная техника',kind:'appliance',equipment:[{kind:'oven'},{kind:'microwave'}]};
    const decoded=kitchenPhotoObservationSchema.parse(decodeKitchenObservationLists({name:'Кухня',rows:[{...row,kind:'tall',modules:[tower]}]}));
    expect(decoded.rows[0].modules[0].zones?.map(zone=>zone.equipment?.kind)).toEqual(['oven','microwave']);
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
  it('применяет измеренную относительную длину острова и размещает подписанное наполнение в фактических индивидуальных ходах',()=>{
    const packet=kitchenFastAssemblySchema.parse(raw());
    const lower=packet.runs.find(row=>row.runId==='low')!;
    lower.finishes={frontMaterial:'front-oak-pale-19'};
    lower.modules.push({id:'waste',name:'Мусорный блок',kind:'pullout',width:460});
    const island=packet.runs.find(row=>row.runId==='island')!;
    expect(fitDrawnIsland(island,{cooktopFraction:.51,lengthInCooktops:2.65})).toMatchObject({extended:true,cooktop:true});
    const card=[{...notes[0],requirements:[...notes[0].requirements,
      'ЛДСП Egger. Кварцевый агломерат AVANT 5800 «Травертин Супл».',
      'Рамочные фасады нижнего яруса','Матовая эмаль, цвет по RAL.','Столешница',
      'Наполнение: 1 лоток для приборов; 2 сушки нижнего крепления в ящиках; блок с 2 мусорными вёдрами.',
      'Выдвижные ящики: 4 шт. BOYARD.',
    ]}];
    const {spec}=fitFastKitchenPacket(packet,'Собери кухню.',card).built;
    const scene=compileScene(spec),estimate=estimateScene(scene,spec);
    expect(scene.panels.filter(part=>part.role==='drawer-front')).toHaveLength(4);
    expect(scene.panels.filter(part=>part.role==='drawer-front').every(part=>part.materialId==='front-enamel-ivory')).toBe(true);
    const contents=scene.solids?.filter(part=>['cutlery-insert','drawer-drying-rack','waste-bin'].includes(part.role));
    expect(contents?.map(part=>part.role)).toEqual(['cutlery-insert','drawer-drying-rack','drawer-drying-rack','waste-bin','waste-bin']);
    const holders=contents!.map(part=>scene.motions?.find(motion=>motion.tracks.some(track=>track.type==='slide'&&track.partIds.includes(part.id))));
    expect(new Set(holders.slice(0,3)).size).toBe(3);
    expect(holders[3]).toBe(holders[4]);
    expect(holders.every(motion=>motion?.kind==='drawer')).toBe(true);
    expect(scene.materials.find(stock=>stock.product?.article==='5800')?.thicknessEstimate).toBe(true);
    expect(estimate.groups.flatMap(group=>group.items).find(item=>item.name.includes('BOYARD'))).toMatchObject({quantity:4,unitPrice:null});
  });
  it('по целой открытой столешнице убирает повторную гипотезу мойки, сохраняя заданную вторую чашу и приборы',()=>{
    const source=kitchenPhotoObservationSchema.parse({name:'Кухня',rows:[
      {id:'low',name:'Ряд под окном',kind:'lower',placement:{type:'wall',wall:'back'},modules:[{id:'sink',name:'Мойка',kind:'sink'}]},
      {id:'tall',name:'Пеналы',kind:'tall',placement:{type:'wall',wall:'back'},modules:[
        {id:'oven',name:'Духовка',kind:'appliance',equipment:{kind:'oven'}},
        {id:'second',name:'Неопределённый прибор',kind:'appliance',equipment:{kind:'oven'}},
      ]},
      {id:'island',name:'Остров',kind:'island',placement:{type:'island',parallelTo:'low'},modules:[
        {id:'unknown',name:'Вторая мойка',kind:'sink',equipment:{kind:'sink'}},
        {id:'hob',name:'Варочная',kind:'open',equipment:{kind:'cooktop'}},
      ]},
      {id:'echo',name:'Повторная гипотеза',kind:'island',placement:{type:'wall',wall:'front'},modules:[{id:'sink',name:'Мойка',kind:'sink'}]},
    ]});
    const proof={corner:'left' as const,island:{completeTop:true}};
    const resolved=reconcileDrawnKitchen(source,proof,'Собери кухню.',notes,7);
    expect(resolved.rows[0].placement).toEqual({type:'wall',wall:'left'});
    expect(resolved.rows.map(row=>row.id)).toEqual(['low','tall','island']);
    expect(resolved.rows[2].modules.map(module=>module.equipment?.kind)).toEqual([undefined,'cooktop']);
    expect(reconcileDrawnKitchen(source,proof,'Нужны две мойки.',notes,7).rows).toHaveLength(4);
    expect(reconcileDrawnKitchen(source,{island:{completeTop:false}},'',notes,7).rows).toHaveLength(4);
    const arranged=completeObservedKitchenPlacement(resolved,{stack:{runId:'tall',image:8,upper:'compact-device'}},[8]);
    expect(arranged.rows[1].modules[0].zones?.map(zone=>zone.equipment?.kind)).toEqual(['oven','compact-device']);
    expect(arranged.rows[1].modules[1].kind).toBe('doors');
  });
  it('связывает отдельно названную мойку у окна с тем же видимым нижним рядом и сохраняет адреса остальных частей',()=>{
    const source=kitchenPhotoObservationSchema.parse({name:'Кухня',rows:[
      {id:'lower',name:'Нижний ряд',kind:'lower',placement:{type:'wall',wall:'back'},modules:[
        {id:'sink',name:'Мойка',kind:'sink'},{id:'draw',name:'Четыре ящика',kind:'drawers',drawers:4},
      ]},
      {id:'window',name:'Ряд под окном',kind:'lower',placement:{type:'wall',wall:'left'},modules:[{id:'sink',name:'Мойка у окна',kind:'sink'}]},
      {id:'tall',name:'Пеналы',kind:'tall',placement:{type:'wall',wall:'back'},modules:[{id:'cup',name:'Пенал',kind:'doors'}]},
      {id:'isle',name:'Остров',kind:'island',placement:{type:'island',parallelTo:'window'},modules:[{id:'hob',name:'Варочная',kind:'open'}]},
    ]});
    const proof={corner:'left' as const,island:{completeTop:true}};
    const result=reconcileDrawnKitchen(source,proof,'Кухня под окном.',notes,4);
    expect(result.rows.map(row=>row.id)).toEqual(['lower','tall','isle']);
    expect(result.rows[0]).toMatchObject({name:'Ряд под окном',placement:{type:'wall',wall:'left'},modules:source.rows[0].modules});
    expect(result.rows[2].placement).toEqual({type:'island',parallelTo:'lower'});
    expect(reconcileDrawnKitchen(source,proof,'Установи две мойки.',notes,4)).toEqual(source);
  });
  it('восстанавливает пропущенный нижний ряд только по видимому стыку, чаше и согласованным ящикам',()=>{
    const source=kitchenPhotoObservationSchema.parse({name:'Независимые ряды кухни',rows:[
      {id:'upper-bank',name:'Ряд пеналов',kind:'tall',placement:{type:'wall',wall:'front'},modules:[{id:'closed',name:'Пенал',kind:'doors'}]},
      {id:'workisle',name:'Остров',kind:'island',placement:{type:'island',parallelTo:'upper-bank'},modules:[{id:'hob',name:'Варочная',kind:'open'}]},
    ]});
    const proof={corner:'right' as const,sink:{centreFraction:.63},island:{completeTop:true},fields:[
      {type:'door' as const,relativeWidth:209},{type:'drawer-stack' as const,relativeWidth:273,drawers:2},
      {type:'drawer-stack' as const,relativeWidth:281,drawers:3},{type:'door' as const,relativeWidth:237},
    ]};
    const card=[{...notes[0],requirements:['Наполнение нижнего яруса: 5 выдвижных ящиков.']}];
    const lower=reconcileDrawnKitchen(source,proof,'',card,2).rows.find(row=>row.kind==='lower');
    expect(lower).toMatchObject({placement:{type:'wall',wall:'left'},modules:[{equipment:{kind:'sink',faucet:'arched-dark'}}]});
    expect(reconcileDrawnKitchen(source,{...proof,sink:undefined},'',card,2)).toEqual(source);
    expect(reconcileDrawnKitchen(source,proof,'',notes,2)).toEqual(source);
  });

  it('отделяет неподтверждённый третий прибор от проверенной пары в том же пенале',()=>{
    const source=kitchenPhotoObservationSchema.parse({name:'Пеналы кухни',rows:[{id:'tall',name:'Пеналы',kind:'tall',modules:[
      {id:'stack',name:'Техника и хранение',kind:'open',zones:[
        {id:'mw',name:'Микроволновая печь',kind:'appliance',equipment:{kind:'microwave'}},
        {id:'oven',name:'Духовой шкаф',kind:'appliance',equipment:{kind:'oven'}},
        {id:'estimate',name:'Отсек под техникой',kind:'appliance',equipment:{kind:'compact-device'}},
        {id:'pantry',name:'Отдельная полка сверху',kind:'doors',shelves:1},
      ]},
    ]}]});
    const proof={stack:{runId:'tall',image:1,upper:'microwave' as const}};
    const arranged=completeObservedKitchenPlacement(source,proof,[1],true);
    const zones=arranged.rows[0].modules[0].zones!;
    expect(zones.filter(zone=>zone.equipment).map(zone=>zone.id)).toEqual(['oven','mw']);
    expect(zones.find(zone=>zone.id==='estimate')).toMatchObject({kind:'doors',doors:1,front:'slab'});
    expect(zones.find(zone=>zone.id==='pantry')).toEqual(source.rows[0].modules[0].zones!.at(-1));
    expect(completeObservedKitchenPlacement(source,proof,[1],false)).toEqual(source);
    source.rows[0].modules[0].zones![2].equipment!.exposed=true;
    expect(completeObservedKitchenPlacement(source,proof,[1],true)).toEqual(source);
  });
  it('выносит эскизное карго из перекрытого угла и опирается на самостоятельное чтение чаши',()=>{
    const source=kitchenPhotoObservationSchema.parse({name:'Пеналы у окна',rows:[
      {id:'win',name:'Ряд под окном',kind:'lower',placement:{type:'wall',wall:'left'},modules:[
        {id:'boxes',name:'Выдвижные ящики',kind:'drawers',drawers:4},
      ]},
      {id:'wall',name:'Пеналы',kind:'tall',placement:{type:'wall',wall:'back'},modules:[
        {id:'cargo',name:'Карго',kind:'pullout'},{id:'closet',name:'Пенал',kind:'doors',doors:2},
      ]},
    ]});
    const proof={corner:'left' as const,island:{completeTop:true},sink:{centreFraction:.35}};
    const observed=reconcileDrawnKitchen(source,proof,'Сделай кухню.',notes,1);
    expect(observed.rows[0].modules.some(module=>module.equipment?.kind==='sink')).toBe(true);
    expect(reconcileDrawnKitchen(source,proof,'Сделай без мойки.',notes,1)).toEqual(source);
    const declared=notes.map(note=>({...note,requirements:note.requirements.slice(0,2)}));
    const built=assembleKitchenObservation(observed,'Сделай кухню.',declared);
    expect(built.runs.find(row=>row.runId==='wall')?.modules.map(module=>module.id)).toEqual(['closet','cargo']);
    const signed=assembleKitchenObservation(observed,'Карго слева.',declared);
    expect(signed.runs.find(row=>row.runId==='wall')?.modules[0].id).toEqual('cargo');
  });
  it('в высокой колонне оставляет подъёмный фасад в короткой верхней зоне при неизвестной высоте полотна',()=>{
    const source=kitchenPhotoObservationSchema.parse({name:'Пеналы',rows:[
      {id:'wall',name:'Пеналы',kind:'tall',placement:{type:'wall',wall:'back'},modules:[
        {id:'cl',name:'Пенал с подъёмным фасадом',kind:'doors',front:'lift'},
      ]},
    ]});
    const result=assembleKitchenObservation(source,'Пенал с подъёмным фасадом.',[]);
    const sections=result.runs[0].modules[0].zones;
    expect(sections?.map(section=>section.front)).toEqual(['slab','lift']);
    expect(sections?.[1].height).toBeLessThan(600);
    expect(sections?.reduce((sum,section)=>sum+section.height,0)).toBe(2400);
  });
  it('добавляет отдельную предусмотренную ТЗ кофейную нишу, когда распознавание оставило только колонны техники',()=>{
    const source=kitchenPhotoObservationSchema.parse({name:'Пеналы',rows:[
      {id:'wall',name:'Пеналы',kind:'tall',placement:{type:'wall',wall:'back'},modules:[
        {id:'cl',name:'Духовой шкаф',kind:'appliance',equipment:{kind:'oven'}},
        {id:'cargo',name:'Высокая выдвижная колонна',kind:'pullout'},
      ]},
    ]});
    const result=assembleKitchenObservation(source,'Пеналы.',[{...notes[0],requirements:notes[0].requirements.slice(1)}]);
    const tall=result.runs[0];
    expect(tall.modules.find(module=>module.id==='cl')?.equipment?.kind).toBe('oven');
    expect(tall.modules.find(module=>module.id==='cargo')?.width).toBe(350);
    expect(tall.modules.find(module=>module.id==='signed-coffee')?.zones?.some(zone=>
      zone.equipment?.kind==='coffee-machine'&&zone.equipment.slideOut)).toBe(true);
  });
  it('засчитывает измеренные части только на готовом GLB с теми же исходниками и оставляет нетронутый результат',async()=>{
    const packet=kitchenFastAssemblySchema.parse(raw());
    const low=packet.runs.find(row=>row.runId==='low')!;
    low.modules=[{id:'one',name:'Левая пара',kind:'drawers',drawers:2,width:600},
      {id:'two',name:'Правая пара',kind:'drawers',drawers:2,width:600},
      {id:'sink',name:'Мойка',kind:'sink',doors:1,width:600},{id:'four',name:'Хранение',kind:'doors',doors:1,width:600}];
    const fields=[{type:'drawer-stack' as const,drawers:2,relativeWidth:250},{type:'drawer-stack' as const,drawers:2,relativeWidth:250},
      {type:'door' as const,relativeWidth:250},{type:'door' as const,relativeWidth:250}];
    expect(fitObservedLowerFrontage(low,fields,{measured:true})).toBe(true);
    const island={runId:'island',cooktopFraction:.5,lengthInCooktops:2.65};
    expect(fitDrawnIsland(packet.runs.find(row=>row.runId===island.runId)!,island).cooktop).toBe(true);
    const {built,overview}=fitFastKitchenPacket(packet,'Собери кухню.',notes);
    const scene=compileScene(built.spec),glb=makeGlb(scene);
    const images=['Первый растр','Второй растр'].map(text=>({name:'view.png',mimeType:'image/png' as const,data:Buffer.from(text).toString('base64')}));
    const input={current:null,history:[],text:'Собери кухню.',images};
    const kitchenPhotoEvidence={images:images.map(({data},i)=>({image:i+1,sha256:createHash('sha256').update(Buffer.from(data,'base64')).digest('hex')})),
      overview,lower:{runId:'low',fields,framed:true},glazing:{runId:'upper',proportions:[1/3,1/3,1/3]},island,stackRun:'tall'};
    const proposal={kind:'propose' as const,...built,kitchenPhotoEvidence};
    const options={approved:false,alreadyReviewed:false};
    expect(await reviewBuiltArtifact(input,proposal,scene,glb,options)).toMatchObject({review:{method:'engineering-observations'}});
    const altered=structuredClone(scene);
    altered.panels.find(part=>part.role==='drawer-front')!.milling=[];
    await expect(reviewBuiltArtifact(input,proposal,altered,glb,options)).rejects.toMatchObject({code:'MODEL_INVALID'});
    await expect(reviewBuiltArtifact({...input,images:[{...images[0],data:images[1].data},images[1]]},proposal,scene,glb,options))
      .rejects.toMatchObject({code:'MODEL_INVALID'});
    await expect(reviewBuiltArtifact(input,proposal,scene,Buffer.alloc(32),options)).rejects.toThrow();
  });
  it('решает напоминание о тёплом отражении проверкой реального стекла, рамы и LED, сохраняя геометрические замечания',()=>{
    const source=[{...notes[0],requirements:[...notes[0].requirements,'Верхние фасады пеналов','Стекло графит в алюминиевой раме','Подсветка LED 3000 K']}];
    const {built,overview}=fitFastKitchenPacket(kitchenFastAssemblySchema.parse(raw()),'',source);
    const scene=compileScene(built.spec);
    const check={runId:'upper',scope:'row' as const,instruction:'Витрины: на фото стекло тёплое/янтарное из-за подсветки — сохранить подписанное графитовое стекло 6 мм в алюминиевой раме, не менять тип'};
    expect(isConfirmedShowcaseReminder(check,overview,built.spec,scene,'',source)).toBe(true);
    const mixed={...check,instruction:check.instruction+' Но число створок нужно исправить.'};
    expect(isConfirmedShowcaseReminder(mixed,overview,built.spec,scene,'',source)).toBe(false);
    const wrong=structuredClone(scene);
    wrong.solids!.find(part=>part.role==='lighting')!.name='Рассеиватель LED 4500 K';
    expect(isConfirmedShowcaseReminder(check,overview,built.spec,wrong,'',source)).toBe(false);
  });
  it('строит глухие полотна из подписанного МДФ с натуральным шпоном на обеих сторонах',()=>{
    const card:SourceNote={...notes[0],transcribed:true,requirements:[
      ...notes[0].requirements,'Корпус','МАТЕРИАЛ ВНУТРЕННИЙ — ЛДСП Egger','Глухие фасады пеналов',
      'МАТЕРИАЛ НАРУЖНЫЙ — Двусторонний шпон натурального дуба, цвет на выбор',
      'МАТЕРИАЛ ВНУТРЕННИЙ — МДФ','Верхние фасады пеналов','Стекло графит в алюминиевой раме',
      'Рамочные фасады нижнего яруса','МАТЕРИАЛ ВНУТРЕННИЙ — МДФ',
    ]};
    const signed=signedTallKitchenFrontStock('',[card]);
    expect(signed).toBe('front-oak-veneered-mdf-19-sketch');
    expect(signedTallKitchenFrontStock('',[{...card,transcribed:undefined}])).toBeUndefined();
    expect(signedTallKitchenFrontStock('',[{...card,requirements:card.requirements.filter(
      (_,i)=>i!==card.requirements.length-5)}])).toBeUndefined();
    expect(signedTallKitchenFrontStock('Дверцы высоких шкафов из МДФ, натуральный дубовый шпон с обеих сторон.',[])).toBe(signed);
    const packet=kitchenFastAssemblySchema.parse(raw());
    const tall=packet.runs.find(row=>row.runId==='tall')!;
    tall.finishes={frontMaterial:'front-oak-pale-19'};
    tall.modules[1].finishes={frontMaterial:'front-oak-pale-19'};
    tall.modules[1].zones![0].finishes={frontMaterial:'front-oak-pale-19'};
    tall.modules[1].zones![1].equipment!.surround=true;
    const {built}=fitFastKitchenPacket(packet,'',[card]);
    const scene=compileScene(built.spec);
    const fronts=kitchenTallFrontInventory(built.spec,scene);
    expect(fronts.some(front=>front.role==='fixed-fascia')).toBe(true);
    expect(fronts.some(front=>/кофемашин/u.test(front.name))).toBe(true);
    expect(fronts.length).toBeGreaterThan(5);
    expect(fronts.every(front=>front.stockId===signed && front.thicknessMm===19 && front.shadeEstimated)).toBe(true);
    expect(scene.panels.filter(part=>part.materialId==='front-glass-graphite-6')).toHaveLength(3);
    expect(scene.panels.filter(part=>part.role==='drawer-front').every(part=>part.materialId==='front-enamel-ivory')).toBe(true);
    expect(scene.materials.find(stock=>stock.id===signed)).toMatchObject({
      thicknessEstimate:true,panelLayers:{core:'mdf',front:'natural-oak-veneer',back:'natural-oak-veneer'},
    });
    verifyGlbParts(makeGlb(scene),scene);
    const review={runId:'tall',scope:'row' as const,
      instruction:'Глухие фасады пеналов перевести с эскизной светлой ЛДСП на двусторонний шпон светлого дуба (front-oak-pale-19) по карточке материалов, как на целевом виде №2.'};
    expect(isConfirmedTallStockReminder(review,fronts,signed)).toBe(true);
    expect(isConfirmedTallStockReminder({...review,instruction:review.instruction+' Сдвинь приборы влево.'},fronts,signed)).toBe(false);
    expect(isConfirmedTallStockReminder({...review,
      instruction:'Глухие фасады пеналов перевести с двустороннего шпона дуба на светлую ЛДСП.'},fronts,signed)).toBe(false);
    expect(isConfirmedTallStockReminder({...review,scope:'placement'},fronts,signed)).toBe(false);
    const part=scene.panels.find(panel=>panel.id===fronts[0].partId)!;
    part.materialId='front-oak-pale-19';
    expect(isConfirmedTallStockReminder(review,kitchenTallFrontInventory(built.spec,scene),signed)).toBe(false);
    expect(()=>verifyTallKitchenFrontStock(built.spec,scene,signed)).toThrow(/основа из МДФ/u);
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
