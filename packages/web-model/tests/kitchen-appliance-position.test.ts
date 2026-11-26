import { expect, it } from 'vitest';
import { kitchenApplianceStackPlacements } from '../src/kitchen-appliance-position.js';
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
