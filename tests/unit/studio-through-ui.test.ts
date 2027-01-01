import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Measurements} from '../../apps/frontend/src/live/RunnerMeasurements';

const unselected={referenceMm:18,thicknessMm:22.5,diameterMm:5,status:'unselected'};
const proposed={...unselected,status:'proposed',variantId:'private-id',name:'Винт <отдельно>',
  lengthMm:27,projectionMm:4.5};
const body={name:'Корпус',count:1,mesh:true,axes:0};
const screw={name:'Винт из образца (в комплекте)',count:2,mesh:false,axes:1};
const base={id:'private-item',panel:'Дверца',title:'Ручка',article:'А1',maker:'Фабрика',
  axes:2,catalogParts:[body,screw]};
function render(rows:unknown[],item:Record<string,unknown>={}){
  const items=rows.map((through,i)=>({...base,...item,key:'private-position-'+i,through}));
  return renderToStaticMarkup(createElement(Measurements,{receipts:[],itemId:'item',jobId:'job',number:1,
    hardware:{sha256:'c'.repeat(64),axes:items.length*2,items}}));
}
const plain=(html:string)=>html.replace(/<[^>]*>/gu,' ').replace(/\s+/gu,' ').trim();

it('показывает фактическую толщину и сверление, даже если исходный каталог называет винт комплектным',()=>{
  const html=render([unselected]);
  const text=plain(html);
  for(const s of ['Толщина панели 22,5 мм','В образце 18 мм','Сквозное отверстие Ø5 мм','Глубина 22,5 мм',
    'Винт не выбран','Винт из образца (в комплекте)'])expect(text).toContain(s);
  expect(text).toMatch(/резьб/iu);
  expect(text).toMatch(/поставк/iu);
  expect(text).not.toMatch(/предложен|выход из плиты|private-/iu);
  expect(text.match(/Состав в БАЗИСе/gu)).toHaveLength(1);
});

it('выводит отдельное предложение с расчётным выходом, суммирует одинаковые установки и скрывает внутренние ключи',()=>{
  const html=render([proposed,{...proposed}]);
  const text=plain(html);
  for(const s of ['Дверца, 2 шт.','Отверстий 4','Предложен винт','Винт &lt;отдельно&gt;','Длина 27 мм',
      'Выход из плиты 4,5 мм','4 шт.'])expect(text).toContain(s);
  expect(text).toMatch(/резьб.*поставк|поставк.*резьб/iu);
  expect(text.match(/Состав в БАЗИСе/gu)).toHaveLength(1);
  expect(text.match(/Предложен винт/gu)).toHaveLength(1);
  expect(html).not.toMatch(/Винт не выбран|<отдельно>|private-|variantId|projectionMm|[·•]/u);
});

it('различает толщины, диаметры и варианты винтов одной ручки даже с одинаковым названием',()=>{
  const html=render([unselected,{...unselected,thicknessMm:24},{...unselected,diameterMm:4.5},
    proposed,{...proposed,variantId:'private-other'},{...proposed,name:'Другая поставка'},
    {...proposed,lengthMm:28,projectionMm:5.5},undefined]);
  expect(html.match(/Дверца, 1 шт\./gu)).toHaveLength(8);
  expect(html.match(/Винт не выбран/gu)).toHaveLength(3);
  expect(html.match(/Предложен винт/gu)).toHaveLength(4);
  expect(plain(html)).toContain('Выход из плиты 5,5 мм');
  expect(html).not.toContain('private-');
});

it('не меняет старые карточки, не подставляет винт в петлю или повреждённую запись',()=>{
  const before=render([undefined]);
  expect(before).toContain('Состав в БАЗИСе');
  expect(before).not.toMatch(/Толщина панели|Винт не выбран|Предложен винт|Выход из плиты|резьб/iu);
  const pivot={edge:'right',support:'Стойка',fromTopMm:100,kinematicsProven:false};
  const door=render([proposed],{pivot});
  expect(door).toContain('Сторона петель');
  expect(door).not.toContain('Предложен винт');
  for(const bad of [null,{},[],{...proposed,status:'ok'},{...proposed,name:' '},{...proposed,lengthMm:NaN},
    {...proposed,projectionMm:Infinity},{...proposed,projectionMm:1},{...unselected,diameterMm:0},
    {...unselected,thicknessMm:-1},{...unselected,referenceMm:0}]){
    const html=render([bad]);
    expect(html).toContain('Состав в БАЗИСе');
    expect(html).not.toMatch(/Предложен винт|Выход из плиты|NaN|Infinity|<отдельно>|private-/u);
  }
});
