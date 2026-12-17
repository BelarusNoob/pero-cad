import {it,expect} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {compileScene} from '../src/scene.js';
import {designProduct} from '../src/product-design.js';

const spec=webSpecSchema.parse({name:'Шкаф',version:1,modules:[
  {id:'m',name:'Шкаф',width:600,height:720,depth:400,shelves:1,doors:2}]});

it('не требует повторно подтвердить габариты, проверенные по заданию и фактической модели',async()=>{
  const assumptions=['Габариты 600 × 720 × 400 мм приняты по размерам заказчика как внешние размеры корпуса.',
    'Ширина изделия 600 мм.'];
  const plan={...spec,assumptions};
  const result=await designProduct({instruction:'Размеры корпуса 600 × 720 × 400 мм без учёта ручек.',previous:{turns:[]},
    references:[],signal:new AbortController().signal},
    async()=>({role:'assistant',content:JSON.stringify({kind:'design',message:'Готово',spec:plan})}));
  if(result.kind!=='designed')throw Error('Нет изделия');
  expect(result.product.checks?.modelStatus).toBe('checked');
  expect(result.product.checks?.review).toEqual([]);
  expect(result.product.spec?.assumptions).toEqual(assumptions);
  expect(result.product.parameters?.['overall.height'].source).toBe('confirmed');
  expect(result.product.checks?.productionReadiness).toBe('incomplete');
  const generic=await designProduct({instruction:'Размеры 600 × 720 × 400 мм.',previous:{turns:[]},
    references:[],signal:new AbortController().signal},
    async()=>({role:'assistant',content:JSON.stringify({kind:'design',message:'Готово',spec:plan})}));
  if(generic.kind!=='designed')throw Error('Нет изделия');
  expect(generic.product.checks?.review).toEqual([assumptions[0]]);
  expect(generic.product.checks?.modelStatus).toBe('review');
});

it('сохраняет на проверке расхождения, допущения по фото, составные фразы и неизвестные размеры',async()=>{
  const unconfirmed=['Габариты 600 × 725 × 400 мм.', 'Ширина изделия 600 мм, вылет ручек 25 мм.',
    'Глубина изделия 400 мм.', 'Ширина изделия 600 мм по фото.', 'По ширине принято стандартное решение.'];
  const result=await designProduct({instruction:'Ширина изделия 600 мм, высота изделия 720 мм.',previous:{turns:[]},
    references:[],signal:new AbortController().signal},async()=>({role:'assistant',content:JSON.stringify({
      kind:'design',message:'Готово',spec:{...spec,assumptions:['Ширина изделия 600 мм.',...unconfirmed]}})}));
  if(result.kind!=='designed')throw Error('Нет изделия');
  expect(result.product.checks?.review).toEqual(unconfirmed);
  expect(result.product.checks?.modelStatus).toBe('review');
});
it('проверяет обе секции и фактическую раскладку по ширине',async()=>{
  const {checkProduct}=await import('../src/product-checks.js');
  const divided=structuredClone(spec);
  divided.modules[0].shelves=2;
  divided.modules[0].partitions=1;
  const scene=compileScene(divided);
  expect(checkProduct(divided,scene).blocking).toEqual([]);
  const shifted=scene.panels.find(p=>p.id==='m/shelf-1-2')!;
  shifted.min[0]-=292;shifted.max[0]-=292;
  expect(checkProduct(divided,scene).blocking.join(' ')).toMatch(/секци/iu);
});
it('не подтверждает опору полки по одной габаритной рамке фигурной детали',async()=>{
  const {checkProduct}=await import('../src/product-checks.js');
  const {rectangle,line}=await import('../src/contours.js');
  const free=webSpecSchema.parse({version:1,name:'Проём',panels:[
    {id:'wall',name:'Рамка',plane:'xy',thickness:16,uSize:600,vSize:600,materialId:'board-oak',
      outline:'custom',contours:[rectangle(600,600),rectangle(400,400).reverse().map(({start,end})=>
        line([100+end[0],100+end[1]],[100+start[0],100+start[1]]))]},
    {id:'item',name:'Полка',role:'shelf',plane:'xz',x:200,y:300,thickness:16,uSize:200,vSize:200,materialId:'board-oak'},
  ]});
  const actual=checkProduct(free,compileScene(free));
  expect(actual.modelStatus).toBe('review');
  expect(actual.review.join(' ')).toMatch(/контакт/iu);
});
it('различает проверенный корпус и неподтверждённую комплектацию',async()=>{
  const {checkProduct}=await import('../src/product-checks.js');
  const report=checkProduct(spec,compileScene(spec));
  expect(report.modelStatus).toBe('checked');
  expect(report.productionReadiness).toBe('incomplete');
  expect(report.productionNotes.join(' ')).toMatch(/петель/iu);
  expect(report.motionCount).toBe(2);
  expect(report.panelCount).toBe(8);
  expect(report.clearances.some(c=>c.gapMm>0)).toBe(true);
});

it('выявляет потерю полки и зазор до соседних деталей после смещения',async()=>{
  const {checkProduct}=await import('../src/product-checks.js');
  const scene=compileScene(spec);scene.panels=scene.panels.filter(p=>p.role!=='shelf');
  const missing=checkProduct(spec,scene);
  expect(missing.blocking.join(' ')).toMatch(/полок/iu);
  const two=webSpecSchema.parse({name:'Узел',version:1,panels:[
    {id:'left',name:'Бок',plane:'yz',thickness:16,uSize:400,vSize:230,materialId:'board-oak'},
    {id:'loose',name:'Полка',role:'shelf',plane:'xz',x:20,thickness:16,uSize:360,vSize:230,materialId:'board-oak'}]});
  expect(checkProduct(two,compileScene(two)).review.join(' ')).toMatch(/контакт|стык/iu);
});

it('возвращает пересечение на исправление до выдачи модели',async()=>{
  const broken={version:1,name:'Корпус',panels:['a','b'].map(id=>({
    id,name:'Деталь',plane:'xz',thickness:16,uSize:300,vSize:380,materialId:'board-oak',
  }))};
  const calls:string[]=[];
  const answer=await designProduct({previous:{turns:[]},instruction:'Собрать шкаф',signal:new AbortController().signal,references:[]},
    async call=>{calls.push(JSON.stringify(call.messages));return {role:'assistant',content:JSON.stringify({
      kind:'design',message:'Шкаф',spec:calls.length===1?broken:spec,
    })}});
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatch(/пересеч|дублир|совпад/iu);
  expect(answer.kind==='designed'&&answer.product.checks?.modelStatus).toBe('checked');
});
