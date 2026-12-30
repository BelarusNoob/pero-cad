import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import type {PanelBand,PanelCard,PanelSheet} from '../../studio/kernel/panel-sheet-types.js';
import {Measurements} from '../../studio/src/live/RunnerMeasurements.js';
import {PanelMaterials} from '../../studio/src/live/PanelMaterials.js';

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
    expect(prior).toContain('Скачать B3D с крепежом');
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
