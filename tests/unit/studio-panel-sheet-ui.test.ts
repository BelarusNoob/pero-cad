import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import type {PanelBand,PanelCard,PanelSheet} from '../../studio/kernel/panel-sheet-types.js';
import {Measurements} from '../../apps/frontend/src/live/RunnerMeasurements.js';
import {PanelMaterials} from '../../apps/frontend/src/live/PanelMaterials.js';

const band:PanelBand={segment:0,material:'Лента дуб',thicknessMm:0.8,widthMm:22,clip:true,
  allowanceMm:0.4,overhungMm:2,lengthMm:317.45,holes:2};
const panel:PanelCard={panelId:71,sourceId:'first',name:'Стенка',material:'Дуб светлый',thicknessMm:18,
  textureDirection:3,textureAngleRad:Math.PI/2,segmentCount:4,bands:[band],catalogHoles:6,edgeHoles:3};
const plain:PanelCard={...panel,panelId:72,sourceId:'second',material:'Берёза',thicknessMm:16,
  textureDirection:null,textureAngleRad:null,bands:[],catalogHoles:0,edgeHoles:0};
const sheet:PanelSheet={coverage:'checked',panels:[plain,panel]};
const selected={id:'b3d-71',sourceId:'first'};
const sha256='c'.repeat(64);
const joints={connections:1,owners:2,axes:5,sha256};
const hardware={items:[{maker:'Завод',article:'A1',title:'Скоба',panel:'Фасад',key:'slot',axes:2}],axes:2,sha256};
const runner={maker:'Фабрика',article:'S/360',title:'Фасад',drawerKey:'a',status:'candidate' as const,
  minDepthMm:370,freeDepthMm:380,rows:[]};
const trial={maker:runner.maker,article:runner.article,drawerKeys:['a'],meshes:18,runnerAxes:6,sha256};

function details(panelSheet:unknown,attachment:object={joints}){
  const props={receipts:[],itemId:'i',jobId:'j',number:1,panelSheet,...attachment};
  return renderToStaticMarkup(createElement(Measurements,props));
}

it('сворачивает ведомость каждого вида сборки и различает одноимённые панели',()=>{
  for(const entry of [{joints},{hardware},{receipts:[runner],trial},{receipts:[runner],hardware:{...hardware,joints}}]){
    const html=details(sheet,entry);
    expect(html.match(/Материалы и кромка/g)).toHaveLength(1);
    expect(html).toMatch(/<details[^>]*><summary[^>]*>Материалы и кромка/);
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html).toContain('Стенка №71');
    expect(html).toContain('Стенка №72');
    expect(html).toContain('Без отверстий под крепёж по каталогу');
    expect(html).not.toMatch(/рас[пк]р?о[ий]|дефект|брак|нужно сверлить|нужно оклеить/i);
  }
  expect(details(sheet,{receipts:[runner]})).not.toContain('Материалы и кромка');
});

it('различает торцевые сверления и входы через кромку на конкретном участке',()=>{
  const html=details(sheet);
  for(const value of ['Дуб светлый','Толщина 18 мм','Лента дуб','Участок 1','0,8 мм','22 мм',
    '317,45 мм','Через кромку 2','В торец 3','порядок операций','глубину сверления','90°','Код направления текстуры 3'])
    expect(html).toContain(value);
  expect(html).not.toMatch(/по вертикали|по горизонтали|TexDir|first|second/i);
  const noEntry=details({...sheet,panels:[{...panel,bands:[{...band,holes:0}]}]});
  expect(noEntry).toContain('В торец 3');
  expect(noEntry).not.toContain('порядок операций');
});

it('на выбранной панели эскиза или сборки показывает только её сведения и исключает чужие идентификаторы',()=>{
  const show=(part=selected,assembly=false,viewer=false,value=sheet)=>
    renderToStaticMarkup(createElement(PanelMaterials,{value,part,assembly,viewer}));
  expect(show()).toContain('Лента дуб');
  expect(show(selected,true)).toContain('Лента дуб');
  expect(show(selected,true)).not.toContain('Берёза');
  const second=show({id:'b3d-72',sourceId:'second'});
  expect(second).toContain('Берёза');
  expect(second).toContain('Кромка не указана');
  expect(second).toContain('Без отверстий под крепёж по каталогу');
  expect(second).not.toMatch(/Лента дуб|текстуры|дефект|брак/i);
  expect(show({...selected,id:'b3d-72'},true)).toBe('');
  expect(show({...selected,sourceId:'other'},true)).toBe('');
  expect(show(selected,true,true)).toBe('');
  expect(show(selected,false,false,{...sheet,panels:[panel,{...plain,sourceId:'first'}]})).toBe('');
});

it('отличает неполные данные от отсутствия отверстий, сохраняет старую сборку без ведомости',()=>{
  const unknown={...panel,material:null,textureDirection:null,textureAngleRad:null,catalogHoles:null,
    edgeHoles:null,bands:[{...band,material:null,holes:null}]};
  const html=details({coverage:'partial',panels:[unknown]});
  expect(html).toContain('Проверка неполная');
  expect(html).toContain('Материал не указан');
  expect(html).not.toMatch(/Без отверстий под крепёж|Через кромку 0|В торец 0|undefined|null|NaN|текстуры/);
  expect(details({coverage:'unavailable',panels:[]})).toContain('Данные панелей недоступны');
  for(const bad of [undefined,null,{panels:[panel]},{coverage:'checked',panels:[null]},
    {...sheet,panels:[{...panel,bands:[null]}]}]){
    const prior=details(bad);
    expect(prior).toContain('Сборка с крепежом');
    expect(prior).not.toContain('Скачать B3D');
    expect(prior).not.toContain('Материалы и кромка');
  }
});

it('не считает нулевую толщину старой записи подтверждённым размером кромки',()=>{
  const html=details({...sheet,panels:[{...panel,bands:[{...band,thicknessMm:0,widthMm:0}]}]});
  expect(html).toContain('Лента дуб');
  expect(html).toContain('Толщина кромки не подтверждена');
  expect(html).not.toContain('0 мм');
  expect(html).not.toMatch(/Через кромку 2|порядок операций/);
});

it('на первой странице большой ведомости оставляет ограниченное число участков, включая сверления',()=>{
  const bands=Array.from({length:250},(_,segment)=>({...band,segment,holes:segment===249?2:0}));
  const html=details({...sheet,panels:[{...panel,bands,segmentCount:250}]});
  expect(html).toContain('Участок 250');
  expect(html).toContain('Следующие участки');
  expect((html.match(/Лента дуб/g)??[]).length).toBeLessThanOrEqual(10);
});

const trimmed={
  contourMm:[680,290],finishedMm:[681,290],coreMm:[679.4,290],blankMm:[679.8,290],
  basis:'trim-assumed',note:'Проверьте настройку ленты.',
};

it('различает размеры контура, заданной панели, основы и заготовки по локальным осям',()=>{
  const value={...sheet,panels:[{...panel,sizes:trimmed}]};
  const view=renderToStaticMarkup(createElement(PanelMaterials,{value,part:selected,assembly:true}));
  for(const html of [details(value),view]){
    expect(html).toMatch(/<details[^>]*>.*Локальные размеры.*U × V.*<\/details>/);
    expect(html).not.toMatch(/<details[^>]* open|ширина фасада|ширина изделия|trim-assumed|blankMm/i);
    const words=html.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ');
    for(const text of ['Контур 680 × 290 мм','Заданная панель 681 × 290 мм',
      'Плита после обработки торцов 679,4 × 290 мм','Заготовка до прифуговки 679,8 × 290 мм',
      'Условный расчёт при подрезке','Раскроем не подтверждено','Проверьте настройку ленты.',
      'Припуск 0,4 мм'])expect(words).toContain(text);
  }
});

it('показывает один размер без поворота, если у панели без кромок он совпадает на всех стадиях',()=>{
  const pair=[274,725];
  const sizes={basis:'plain',note:'Без обработки торцов.',contourMm:pair,finishedMm:pair,coreMm:pair,blankMm:pair};
  const html=details({...sheet,panels:[{...plain,sizes}]});
  expect(html.match(/274 × 725 мм/g)).toHaveLength(1);
  expect(html).toContain('U × V');
  expect(html).toContain('Контур, готовая панель, плита и заготовка');
  expect(html).not.toMatch(/725 × 274|Условный расчёт|Припуск/);
});

it('подменяет данные о размерах вместе с выбранной панелью, в том числе у одноимённых деталей',()=>{
  const sizes={...trimmed,contourMm:[202,377],basis:'unresolved',note:'У другой стенки кромка не определена.'};
  const value={...sheet,panels:[{...panel,sizes:trimmed},{...plain,sizes}]};
  const choose=(part:typeof selected)=>renderToStaticMarkup(createElement(PanelMaterials,{value,part,assembly:true}));
  expect(choose(selected)).toContain('679,8 × 290 мм');
  expect(choose(selected)).not.toContain('202 × 377 мм');
  const second=choose({id:'b3d-72',sourceId:'second'});
  expect(second).toContain('202 × 377 мм');
  expect(second).not.toMatch(/679,8 × 290|Проверьте настройку ленты/);
});

it('при неопределённой обработке показывает только контур с пояснением без подстановки остальных размеров',()=>{
  const sizes={...trimmed,basis:'unresolved',note:'Участок с дугой требует сверки.'};
  for(const row of [sizes,{...sizes,finishedMm:null,coreMm:null,blankMm:null}]){
    const html=details({...sheet,panels:[{...panel,sizes:row}]});
    expect(html).toContain('680 × 290 мм');
    expect(html).toContain('Участок с дугой требует сверки.');
    expect(html).not.toMatch(/681 ×|679,4 ×|679,8 ×|прифуговки|подтверждено раскроем/);
  }
});

it('не теряет сведения о панели при прежнем формате или ошибке в размерах, не выдумывает припуск',()=>{
  for(const sizes of [undefined,null,{...trimmed,contourMm:[32]}, {...trimmed,contourMm:[NaN,-1]}]){
    const html=details({...sheet,panels:[{...panel,sizes,bands:[{...band,allowanceMm:null}]}]});
    expect(html).toContain('Дуб светлый');
    expect(html).toContain('Лента дуб');
    expect(html).not.toMatch(/Локальные размеры|Припуск|NaN|undefined/);
  }
  expect(details({...sheet,panels:[{...panel,bands:[{...band,allowanceMm:0}]}]})).toContain('Припуск 0 мм');
});

const projection={id:'facade-ash-1',rotationDeg:270,scaleMm:560.5,scaleMmY:930};
const decor={...projection,fallbackColor:'#A86B24',product:{manufacturer:'Фабрика',article:'А-24.07',decor:'Ясень светлый'}};

it('отличает проекцию PERO от назначения БАЗИСа и не обещает переноса локальной фактуры',()=>{
  const value={...sheet,panels:[{...panel,grain:'u',textureDirection:1,decor},plain]};
  const chosen=renderToStaticMarkup(createElement(PanelMaterials,{value,part:selected,assembly:true}));
  for(const html of [details(value),chosen]){
    for(const text of ['Фабрика','А-24.07','Ясень светлый','Проекция PERO 270°','Повтор 560,5 × 930 мм',
      'Рисунок БАЗИСа вдоль U','Резервный цвет студии #A86B24','локальной библиотеки'])
      expect(html).toContain(text);
    expect(html).not.toMatch(/<img|facade-ash-1|PERO_TEXTURE|встроена в B3D|вдоль V/);
  }
  const other=renderToStaticMarkup(createElement(PanelMaterials,{value,part:{id:'b3d-72',sourceId:'second'},assembly:true}));
  expect(other).not.toMatch(/А-24.07|Проекция PERO|Рисунок БАЗИСа|Резервный цвет/);
});

it('распознаёт направление только с подтверждённой парой, без карточки товара не угадывает производителя',()=>{
  const v=details({...sheet,panels:[{...plain,textureDirection:2,grain:'v'}]});
  expect(v).toContain('Рисунок БАЗИСа вдоль V');
  expect(v).not.toMatch(/Проекция PERO|локальной библиотеки/);
  const unfamiliar=details({...sheet,panels:[{...panel,grain:'u',decor:projection}]});
  expect(unfamiliar).toContain('Проекция PERO 270°');
  expect(unfamiliar).toContain('Код направления текстуры 3');
  expect(unfamiliar).not.toMatch(/Рисунок БАЗИСа вдоль|артикул|А-24.07/i);
  const unset=details({...sheet,panels:[{...plain,decor:projection}]});
  expect(unset).toContain('Проекция PERO 270°');
  expect(unset).not.toMatch(/Рисунок БАЗИСа вдоль|Код направления/);
});

it('не раскрывает пути и произвольные поля повреждённой карточки и сохраняет остальную ведомость',()=>{
  for(const bad of [{id:'../secret.png'},{id:'https://test.invalid/'},{scaleMmY:null},{scaleMm:0},{rotationDeg:NaN}]){
    const value={...sheet,panels:[{...panel,decor:{...decor,...bad}}]};
    const html=details(value);
    expect(html).toContain('Лента дуб');
    expect(html).not.toMatch(/Проекция PERO|А-24.07|secret|test.invalid|NaN/);
  }
  const product={...decor.product,article:'C:\\private\\image.png'};
  const html=details({...sheet,panels:[{...panel,decor:{...decor,product,fallbackColor:'url(private)',file:'PRIVATE'}}]});
  expect(html).toContain('Проекция PERO 270°');
  expect(html).not.toMatch(/private|Фабрика|Резервный цвет/i);
});
