import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Measurements} from '../../apps/frontend/src/live/RunnerMeasurements';

const sha256='d'.repeat(64);
const onsite={side:'left',panel:'Вставка',host:'Боковина',fromEdgesMm:{front:18,back:199},
  supportYmm:298.75,bottomYmm:300,gapMm:1.25,overlapMm:7.5,shoulderClearanceMm:0,seated:false,notes:[]};
const hardware={sha256,axes:1,items:[{key:'private-key',id:'private-catalog',maker:'Фабрика',
  article:'A1',title:'Держатель',panel:'Боковина',axes:1}]};
const connections={sha256,coverage:'checked',panels:2,linkedOwners:0,unknownHoles:0,crossGroupOwners:0,notes:[],
  groups:[{moduleId:'private-id',moduleName:'Корпус',groupId:null,name:'Корпус',kind:'fixed',
    components:[[{name:'Боковина',sourceId:'support-private',holes:1}],[{name:'Вставка',sourceId:'item-private',holes:0}]]}]};

function render(bearings:unknown,base:Record<string,unknown>={}){
  return renderToStaticMarkup(createElement(Measurements,{itemId:'item',jobId:'job',number:1,receipts:[],
    hardware:{...hardware,bearings,...base},connections}));
}
function summary(html:string){
  return html.match(/<summary[^>]*>Опирание панелей[\s\S]*?<\/summary>/u)?.[0]??'';
}
function plain(html:string){return html.replace(/<[^>]*>/gu,' ').replace(/\s+/gu,' ').trim();}

it('сворачивает замеры, отличает зазор от пересечения и объясняет опору без жёсткого крепления',()=>{
  const html=render({rows:[onsite,{...onsite,side:'right',host:'Стойка <дальняя>',gapMm:-0.125,supportYmm:300.125,
    notes:['Проверьте высоту.']}],notes:['Несущая способность не проверена.']});
  expect(summary(html)).toContain('0 из 2');
  expect(summary(html)).toMatch(/зазор/iu);
  expect(summary(html)).toMatch(/пересеч/iu);
  expect(html).not.toMatch(/<details[^>]* open/u);
  for(const s of ['Зазор 1,25 мм','Пересечение 0,125 мм','Верх опоры 298,75 мм','Низ панели 300 мм',
      'Заход под панель 7,5 мм','Проверьте высоту.','Несущая способность не проверена.','Стойка &lt;дальняя&gt;'])
    expect(plain(html)).toContain(s);
  expect(html).toMatch(/съёмн.+креп/iu);
  expect(html).not.toMatch(/private|<дальняя>|[·•]|можно в производство|жёстко закреплена/iu);
  expect(render(undefined)).not.toMatch(/Опирание панелей|съёмн/iu);
});

it('чередует стороны от одного края независимо от порядка, показывает замечание о смещении и нулевом запасе',()=>{
  const site=(side:string,front:number,host:string)=>({...onsite,host,side,fromEdgesMm:{back:217-front,front},
    supportYmm:300.0000002,gapMm:-0.0000002,seated:true});
  const html=render({rows:[site('right',180,'Правая дальняя'),site('left',200,'Левая дальняя'),
    site('right',16,'Правая ближняя'),site('left',36,'Левая ближняя')],
    notes:['Справа опоры сдвинуты на 20 мм.']});
  expect(summary(html)).toContain('4 из 4');
  const body=plain(html);
  expect(body).toMatch(/Левая ближняя.*Правая ближняя.*Левая дальняя.*Правая дальняя/u);
  expect(body).toContain('От переднего края 16 мм');
  expect(body).toContain('От заднего края 201 мм');
  expect(body).toContain('Справа опоры сдвинуты на 20 мм.');
  expect(body).toMatch(/нет запаса|запас.*нулев/iu);
  expect(body).not.toMatch(/пересечение|прочность подтверждена|−0 мм|-0 мм/iu);
});

it('не выводит контакт по одному совпадению высоты и разделяет панели с опорами спереди и сзади',()=>{
  const site={...onsite,supportYmm:300,gapMm:0,side:'back',fromEdgesMm:{left:21,right:32},
    overlapMm:0,shoulderClearanceMm:null};
  const html=render({rows:[site,{...site,side:'front',panel:'Другая вставка',overlapMm:4,
    shoulderClearanceMm:0.25,seated:true}],notes:[]});
  expect(summary(html)).toContain('1 из 2');
  const body=plain(html);
  for(const s of ['Другая вставка','Спереди','Сзади','От левого края 21 мм','От правого края 32 мм',
    'Запас у буртика 0,25 мм','Контакт не подтверждён'])expect(body).toContain(s);
  expect(body).not.toMatch(/null|undefined|NaN/u);
});

it('показывает одинаковые замечания один раз на всю панель и оставляет индивидуальные у её опор',()=>{
  const first={...onsite,notes:['Проверьте допуски партии.']};
  const second={...first,side:'right',notes:[...first.notes,'Проверьте торец справа.']};
  const html=render({rows:[first,second],notes:[]});
  expect(html.match(/Проверьте допуски партии/gu)).toHaveLength(1);
  expect(plain(html)).toMatch(/Справа.*Проверьте торец справа/u);
});

it('не принимает испорченные измерения за успех и не теряет достоверные карточки крепежа',()=>{
  for(const row of [null,{},[],{...onsite,side:'top'},{...onsite,panel:''},{...onsite,notes:[1]},
    {...onsite,fromEdgesMm:null},{...onsite,fromEdgesMm:{front:12}},{...onsite,fromEdgesMm:{left:12,right:4}},
    {...onsite,shoulderClearanceMm:NaN},{...onsite,overlapMm:Infinity},{...onsite,seated:true}]){
    const html=render({rows:[row],notes:[]});
    expect(html).toContain('Держатель');
    expect(html).not.toContain('Опирание панелей');
  }
  expect(render({rows:[onsite],notes:[]},{sha256:'bad'})).not.toContain('Опирание панелей');
});

const bearingPanel={name:'Вставка без сверлений',sourceId:'insert-private',holes:0,bearingContacts:4};
const bodyPanels=[{name:'Первая стойка',sourceId:'one',holes:3},{name:'Вторая стойка',sourceId:'two',holes:3}];
const fixed={...connections.groups[0],components:[bodyPanels,[bearingPanel]]};
const door={...fixed,kind:'rotation',groupId:'turn',components:[[{name:'Дверца',sourceId:'door',holes:2}]]};
const fixedReport={...connections,panels:4,linkedOwners:2,groups:[fixed,door]};
function bearingConnections(patch:Record<string,unknown>={},includeMeasurements=true,contacts=4){
  const bearing={...onsite,seated:true,supportYmm:300,gapMm:0,shoulderClearanceMm:.5};
  const bearings=includeMeasurements?{rows:Array.from({length:contacts},()=>bearing),notes:[]}:undefined;
  return renderToStaticMarkup(createElement(Measurements,{itemId:'item',jobId:'job',number:1,receipts:[],
    hardware:{...hardware,bearings},connections:{...fixedReport,...patch}}));
}

it('показывает съёмную панель без предупреждения о сборке только при подтверждённых опорах текущего файла',()=>{
  for(const components of [fixed.components,[...fixed.components].reverse()]){
    const html=bearingConnections({groups:[{...fixed,components},door]});
    expect(html).toContain('Панель «Вставка без сверлений» лежит на опорах.');
    expect(html).not.toMatch(/Нет подтверждённой связи|Соединение с другими панелями не подтверждено|lc-connections-review|insert-private/u);
    expect(html).toContain('Жёсткое крепление не подтверждено.');
    expect(html).toContain('По ней нельзя проверить наличие механизма.');
    expect(summary(html)).toContain('Контакт 4 из 4');
    expect(html).not.toMatch(/прочность подтверждена|гарантирована устойчивость/iu);
  }
  expect(bearingConnections({sha256:'f'.repeat(64)})).not.toContain('лежит на опорах.');
});

it('описывает одиночный контакт без вывода об устойчивости панели',()=>{
  const single={...fixed,components:[bodyPanels,[{...bearingPanel,bearingContacts:1}]]};
  const html=bearingConnections({groups:[single,door]},true,1);
  expect(html).toContain('У панели «Вставка без сверлений» подтверждён контакт с опорой.');
  expect(html).toContain('Жёсткое крепление не подтверждено.');
  expect(summary(html)).toContain('Контакт 1 из 1');
  expect(html).not.toMatch(/лежит на опорах|устойчивость подтверждена|надёжно держится/iu);
});

it('сохраняет предупреждение при другом разрыве, неясном результате и совпадающих названиях',()=>{
  const unsupported={name:bearingPanel.name,sourceId:'separate',holes:0};
  const other={name:'Отдельная деталь',sourceId:'other',holes:0};
  const check=(patch:Record<string,unknown>,shown=true)=>{
    const html=bearingConnections(patch,shown);
    expect(html).toContain('Нет подтверждённой связи');
    expect(html).toContain('lc-connections-review');
    expect(html).not.toContain('лежит на опорах.');
    return html;
  };
  check({},false);
  check({coverage:'partial',unknownHoles:1});
  for(const bearingContacts of [undefined,null,0,-1,'4',.5,Number.MAX_SAFE_INTEGER+1])
    check({groups:[{...fixed,components:[bodyPanels,[{...bearingPanel,bearingContacts}]]},door]});
  check({groups:[{...fixed,components:[[...bodyPanels,{...bearingPanel,holes:1}],[unsupported]]}],panels:4});
  check({groups:[{...fixed,components:[[bodyPanels[0]],[bearingPanel]]}],panels:2});
  const loose=check({groups:[{...fixed,components:[...fixed.components,[other]]},door],panels:5});
  expect(loose).toContain('у панели «Отдельная деталь»');
  check({groups:[fixed,door,{...fixed,moduleId:'additional',components:[[other]]}],panels:5});
  check({groups:[fixed,{...door,components:[...door.components,[other]]}],panels:5});
});
