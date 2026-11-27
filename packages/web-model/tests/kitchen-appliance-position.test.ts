import { expect, it } from 'vitest';
import { fitKitchenStackElevation, kitchenApplianceStackPlacements, placeKitchenCornerNiche } from '../src/kitchen-appliance-position.js';
import { kitchenRunSchema, type KitchenOverview } from '../src/kitchen-layout.js';

const run=kitchenRunSchema.parse({runId:'tall-bank',modules:[
  {id:'coffee',kind:'open',name:'Кофейная секция',width:610,zones:[
    {id:'storage',kind:'doors',name:'Хранение',height:600},
    {id:'coffee',kind:'appliance',name:'Кофе',height:500,equipment:{kind:'coffee-machine',slideOut:true}},
  ]},
  {id:'pair',kind:'open',name:'Видимая колонна',width:620,zones:[
    {id:'oven',name:'Духовой шкаф',kind:'appliance',height:680,equipment:{kind:'oven'}},
    {id:'compact',name:'Компактный прибор',kind:'appliance',height:530,equipment:{kind:'compact-device'}},
  ]},
  {id:'cargo',kind:'pullout',name:'Карго',width:350},
  {id:'cabinet',kind:'doors',name:'Обычное хранение',width:840,doors:2},
]});
const tall:KitchenOverview['plans'][number]={id:'tall-bank',name:'Пеналы',kind:'tall',purpose:'Высокие шкафы',
  origin:[0,0,2200],yaw:0,length:2420,height:2250,depth:620};

it.each([0,1] as const)('считает центры относительно физически примыкающего торца %s при сохранении карго и столбца',far=>{
  const lower:KitchenOverview['plans'][number]={id:'window',name:'Ряд у окна',kind:'lower',purpose:'Мойка',
    origin:[far?2420:620,0,300],yaw:270,length:1900,height:900,depth:620};
  const choices=kitchenApplianceStackPlacements(run,tall,lower,.69);
  expect(choices.length).toBeGreaterThan(0);
  for(const choice of choices){
    const index=choice.modules.findIndex(module=>module.id==='pair');
    const start=choice.modules.slice(0,index).reduce((sum,module)=>sum+module.width,0);
    const center=(start+310-30)/(2420-60);
    expect(Math.abs((far?1-center:center)-.69)).toBeLessThan(.025);
    expect(choice.modules[index]).toEqual(run.modules[1]);
    expect(choice.modules.find(module=>module.id==='cargo')?.width).toBe(350);
    expect(choice.modules.reduce((sum,module)=>sum+module.width,0)).toBeCloseTo(2420,5);
  }
  expect(run.modules.map(module=>module.id)).toEqual(['coffee','pair','cargo','cabinet']);
});

it('оставляет видимый просвет и короткое верхнее хранение на самом краю банка с подвижной техникой',()=>{
  const lower:KitchenOverview['plans'][number]={id:'lower',name:'Низ',kind:'lower',purpose:'Мойка',
    origin:[620,0,300],yaw:270,length:1900,height:900,depth:620};
  const upper:KitchenOverview['plans'][number]={id:'upper',name:'Витрины',kind:'upper',purpose:'Остекление',
    origin:[0,2250,2200],yaw:0,length:2420,height:450,depth:340};
  const niche=placeKitchenCornerNiche(run,tall,lower,upper,{widthFraction:.19,topBelowGlazing:1.5})!;
  expect(niche.row.modules[0].width).toBeCloseTo(459.8,5);
  expect(niche.row.modules[0].zones?.map(zone=>[zone.kind,zone.height])).toEqual([['doors',906],['open',669],['doors',675]]);
  const next=kitchenApplianceStackPlacements(niche.row,tall,lower,.69,niche.lockedId);
  expect(next.length).toBeGreaterThan(0);
  expect(next.every(candidate=>candidate.modules[0].id===niche.lockedId&&candidate.modules[0].width===459.8)).toBe(true);
});

it('учитывает наблюдаемую нишу когда предварительный состав содержит только приборы и выдвижную колонну',()=>{
  const onlyHardware={...run,modules:run.modules.filter(module=>module.id!=='cabinet')};
  const lower:KitchenOverview['plans'][number]={id:'low',name:'Низ',kind:'lower',purpose:'Мойка',
    origin:[620,0,300],yaw:270,length:1900,height:900,depth:620};
  const glass:KitchenOverview['plans'][number]={id:'glass',name:'Витрина',kind:'upper',purpose:'Стекло',
    origin:[0,2250,2200],yaw:0,length:1580,height:450,depth:340};
  const result=placeKitchenCornerNiche(onlyHardware,{...tall,length:1580},lower,glass,{widthFraction:.19,topBelowGlazing:1.51})!;
  expect(result.row.modules[0].zones?.some(zone=>zone.kind==='open')).toBe(true);
  expect(result.row.modules.filter(module=>onlyHardware.modules.some(previous=>previous.id===module.id))).toEqual(onlyHardware.modules);
  expect(result.row.modules[0].width).toBeGreaterThan(350);
});

it('сохраняет ширины заданной техники и карго у края допустимого диапазона полной фасадной плоскости',()=>{
  const full=kitchenRunSchema.parse({runId:'bank',modules:[
    {id:'niche',kind:'open',name:'Подтверждённая ниша',width:460},
    {...run.modules[0],width:980}, {...run.modules[1],width:640}, {...run.modules[2],width:370},
  ]});
  const lower:KitchenOverview['plans'][number]={id:'lower',name:'Низ',kind:'lower',purpose:'Ряд',origin:[620,0,300],
    yaw:270,length:1900,height:900,depth:620};
  const candidates=kitchenApplianceStackPlacements(full,{...tall,length:2450},lower,.695,'niche');
  const result=candidates.find(row=>row.modules.map(m=>m.id).join(',')==='niche,coffee,pair,cargo');
  expect(result?.modules.map(m=>m.width)).toEqual([460,980,640,370]);
  expect(result?.modules[2].zones).toEqual(full.modules[2].zones);
});

it('восстанавливает эскизную высоту пары по общему верхнему датуму и сохраняет остальные корпуса',()=>{
  const candidate=structuredClone(run), cabinet=candidate.modules[1];
  cabinet.zones!.push({id:'below',name:'Отсек под техникой',kind:'doors',height:1040,doors:1});
  const glaze:KitchenOverview['plans'][number]={id:'display',name:'Витрина',kind:'upper',purpose:'Верхняя витрина',
    origin:[0,2250,2200],yaw:0,height:460,depth:340};
  const registered=fitKitchenStackElevation(candidate,tall,glaze,2.7);
  const shapes=registered.modules[1].zones!;
  expect(shapes.map(zone=>zone.id)).toEqual(['below','oven','compact','case-above']);
  expect(shapes.map(zone=>zone.height)).toEqual([990,580,530,150]);
  expect(shapes[1].equipment).toEqual(cabinet.zones![0].equipment);
  expect(shapes.reduce((height,zone)=>height+zone.height,0)).toBe(2250);
  expect(registered.modules.filter(module=>module.id!=='pair')).toEqual(candidate.modules.filter(module=>module.id!=='pair'));
  expect(fitKitchenStackElevation(candidate,tall,glaze,.8)).toBe(candidate);
  cabinet.zones![2].equipment={kind:'coffee-machine',slideOut:true};
  expect(fitKitchenStackElevation(candidate,tall,glaze,2.7)).toBe(candidate);
});
