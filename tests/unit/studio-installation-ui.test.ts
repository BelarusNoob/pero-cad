import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Measurements} from '../../apps/frontend/src/live/RunnerMeasurements';

const sha256='a'.repeat(64),other='b'.repeat(64);
const row={maker:'Фабрика',article:'M-16',title:'Держатель',panel:'Верхний фасад',count:2,
  needs:[{title:'Упоры',count:4,candidates:3,note:'Сверьте расположение пары.'},
    {title:'Проверить зацепление'}]};
const hardware={items:[{...row,key:'A',axes:2},{...row,key:'B',axes:2}],sha256,axes:4};
const joints={connections:2,owners:4,axes:10,sha256};
const receipt={maker:row.maker,article:row.article,title:'Ящик справа',drawerKey:'a',status:'candidate' as const,
  minDepthMm:370,freeDepthMm:380,rows:[]};
const runner={receipts:[receipt],trial:{maker:row.maker,article:row.article,drawerKeys:['a'],meshes:8,
  runnerAxes:6,sha256}};
const installation={sha256,rows:[row]};
function render(file:Record<string,unknown>,report:unknown){
  const props={itemId:'item',jobId:'job',number:1,receipts:[],...file,installation:report};
  return renderToStaticMarkup(createElement(Measurements,props));
}

it('сворачивает монтаж, разделяет установленное количество, потребность и найденные на панели детали',()=>{
  const html=render({hardware},installation);
  expect(html).toMatch(/<details[^>]*><summary[^>]*>Для монтажа/u);
  expect(html).not.toMatch(/<details[^>]* open/u);
  const section=html.split('Для монтажа')[1];
  for(const sample of ['Держатель','Верхний фасад','Фабрика','M-16','2 шт.','Упоры','Нужно 4 шт.',
    'На этой панели найдено 3 шт.','Сверьте расположение пары.','Проверить зацепление',
    'не подтверждает монтаж','Передавать в производство пока нельзя'])expect(section).toContain(sample);
  expect(section).not.toMatch(/Нужно (8|1) шт|осталось|недостаёт|установка подтверждена|проверено полностью|[·•]/iu);
});

it('различает ноль, непроверенные детали и спорную принадлежность без вычитания из потребности',()=>{
  const needs=[{title:'Фиксаторы',count:2,candidates:0},{title:'Винты',count:4},
    {title:'Планки',count:2,candidates:2,ambiguous:true}];
  const html=render({hardware},{sha256,rows:[{...row,needs}]});
  expect(html).toContain('На этой панели подходящих деталей не найдено.');
  expect(html).toContain('На этой панели найдено 2 шт.');
  expect(html).toContain('могут относиться к разным узлам');
  expect(html.match(/Нужно 2 шт\./gu)).toHaveLength(2);
  expect(html.split('Винты')[1].split('Планки')[0]).not.toMatch(/На этой панели|совпаден|найдено/u);
  expect(html).not.toMatch(/осталось|не хватает|совпадает полностью|подтверждено|все на месте/iu);
});

it('поддерживает все три вида выдачи и связывает раздел с главным файлом, а не с промежуточным слоем',()=>{
  const group={...row,panel:undefined,needs:[{title:'Уточнить крепление'}]};
  const report={sha256,rows:[group]};
  for(const file of [{hardware},{joints},runner]){
    const html=render(file,report);
    expect(html.match(/Для монтажа/gu)).toHaveLength(1);
    expect(html).toContain('Уточнить крепление');
    expect(html).not.toMatch(/На этой панели|Нужно 1 шт|undefined|null/u);
    expect(render(file,undefined)).not.toContain('Для монтажа');
    expect(render(file,{...report,sha256:other})).not.toContain('Для монтажа');
  }
  expect(render({...runner,joints,hardware:{...hardware,sha256:other}},report)).not.toContain('Для монтажа');
  expect(render({...runner,trial:{...runner.trial,drawerKeys:['missing']}},report)).not.toContain('Для монтажа');
  expect(render({},report)).not.toContain('Для монтажа');
});

it('скрывает повреждённую сводку без потери данных о сборке',()=>{
  const invalid=[null,{},[],{sha256,rows:[]},{sha256,rows:[null]},{sha256,rows:[{...row,count:0}]},
    ...[{title:''},{title:'Упор',count:-1},{title:'Упор',candidates:-1},{title:'Упор',candidates:1.5},
      {title:'Упор',note:{}},{title:'Упор',ambiguous:'нет'}].map(need=>({sha256,rows:[{...row,needs:[need]}]}))];
  for(const item of invalid){
    const html=render({hardware},item);
    expect(html).toContain('Сборка с фурнитурой');
    expect(html).not.toContain('Для монтажа');
  }
});

it('при препятствии на оси просит проверить возможность затяжки до установки фурнитуры',()=>{
  const access={coverage:'checked',examined:1,issues:[{ownerId:15,panelId:3,panel:'Дно',kind:'profile',
    distanceMm:1,cup:{diameterMm:15,depthMm:10,axisBlocked:true}}]};
  const html=render({joints,access},undefined);
  expect(html).toContain('Проверьте, можно ли затянуть стяжки до установки');
  expect(html).not.toContain('Затяните стяжки до');
});
