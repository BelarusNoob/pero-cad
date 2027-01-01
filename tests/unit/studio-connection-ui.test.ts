import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Measurements} from '../../apps/frontend/src/live/RunnerMeasurements';

const sha256='d'.repeat(64),other='e'.repeat(64);
const panel=(name:string,holes=1)=>({sourceId:'id of '+name,name,holes});
const front=panel('Лицевая деталь',2);
const slide={moduleId:'side 1',moduleName:'Тумба',groupId:'box-1',kind:'slide',name:'Верхний ящик',
  components:[[panel('Спинка'),panel('Борт')],[front]]};
const report={sha256,coverage:'checked',panels:3,linkedOwners:1,crossGroupOwners:0,unknownHoles:0,groups:[slide],notes:[]};
const hardware={items:[{maker:'Фабрика',key:'h',article:'T1',title:'Кнопка',panel:'Передняя часть',axes:2}],sha256,axes:2};
const joints={connections:1,owners:1,axes:2,sha256};
const receipt={maker:'Фабрика',article:'T2',title:'Верхний ящик',drawerKey:'a',status:'candidate' as const,
  minDepthMm:370,freeDepthMm:380,rows:[]};
const runner={receipts:[receipt],trial:{maker:receipt.maker,article:receipt.article,drawerKeys:['a'],meshes:8,
  runnerAxes:6,sha256}};
function render(value:unknown,file:Record<string,unknown>={hardware}){
  const props={itemId:'item',jobId:'job',number:1,receipts:[],...file,connections:value};
  return renderToStaticMarkup(createElement(Measurements,props));
}
function summary(html:string){
  return html.match(/<summary[^>]*>Связи деталей[\s\S]*?<\/summary>/u)?.[0]??'';
}

it('сразу называет отдельную панель ящика, сохраняя подробности внутри закрытого раздела',()=>{
  const html=render(report);
  expect(html).toMatch(/<details[^>]*><summary[^>]*>Связи деталей/u);
  expect(html).not.toMatch(/<details[^>]* open/u);
  expect(summary(html)).toContain('Нет подтверждённой связи');
  expect(summary(html)).toContain(front.name);
  expect(summary(html)).not.toContain('Спинка');
  for(const s of ['Тумба','Верхний ящик','Спинка','Борт','2 отверстия','1 отверстие','Передавать в производство пока нельзя'])
    expect(html).toContain(s);
  expect(html).not.toMatch(/id of |box-1|side 1|UID|FastID|не закреплен|не закреплён|[·•]/iu);
});

it('для главной сборки и отдельной пары направляющих сверяет файл и показывает только одну сводку',()=>{
  for(const file of [{hardware},{joints},runner,{...runner,hardware,joints}]){
    expect(render(report,file).match(/Связи деталей/gu)).toHaveLength(1);
    expect(render({...report,sha256:other},file)).not.toContain('Связи деталей');
    expect(render(undefined,file)).not.toContain('Связи деталей');
  }
  expect(render(report,{...runner,joints,hardware:{...hardware,sha256:other}})).not.toContain('Связи деталей');
  expect(render(report,{...runner,trial:{...runner.trial,drawerKeys:['another']}})).not.toContain('Связи деталей');
  expect(render(report,{})).not.toContain('Связи деталей');
});

it('не требует межпанельного крепежа для одиночной двери и не обещает наличие механизма',()=>{
  const door={...slide,kind:'rotation',name:'Левая дверь',components:[[panel('Створка',0)]]};
  const solo=render({...report,groups:[door],panels:1,linkedOwners:0});
  expect(summary(solo)).toContain('Связи деталей');
  expect(solo).toContain('Левая дверь');
  expect(solo).toContain('0 отверстий');
  expect(solo).not.toMatch(/Нет подтверждённой связи|нужно соединить|нет крепления|механизм установлен|всё готово/iu);
  const fixed={...slide,kind:'fixed',groupId:null,name:'Корпус',components:[[panel('Крышка'),panel('Стенка')]]};
  const complete=render({...report,groups:[fixed,door]});
  expect(complete).toContain('Корпус');
  expect(complete).not.toContain('Нет подтверждённой связи');
});

it('показывает неполноту проверки и отдельно считает крепёж между группами',()=>{
  const separate={...slide,kind:'fixed',groupId:null,name:'Корпус',
    components:[[panel('Полка'),panel('Опора')],[panel('Цоколь'),panel('Ножка')]]};
  const html=render({...report,coverage:'partial',panels:4,linkedOwners:2,groups:[separate],crossGroupOwners:1,unknownHoles:2,
    notes:['Проверьте съёмные детали.']});
  expect(summary(html)).toMatch(/неполная|частично/iu);
  expect(html).toContain('Проверьте съёмные детали.');
  expect(html).toMatch(/между группами[^<]{0,40}1/iu);
  expect(html).toMatch(/без подтверждённой панели[^<]{0,30}2/iu);
  expect(html).toContain('Цоколь');
  const empty=render({...report,coverage:'unavailable',panels:0,groups:[],linkedOwners:0});
  expect(summary(empty)).toMatch(/нет данных|не удалось проверить/iu);
  expect(empty).not.toMatch(/все детали связаны|всё готово/iu);
});

it('не смешивает испорченную информацию о связях с надёжными сведениями о фурнитуре',()=>{
  for(const bad of [null,{},[],{...report,panels:99},{...report,linkedOwners:-1},{...report,groups:[null]},
    {...report,notes:[{}]},...[[[]],[[front],[front]],[[{...front,holes:-2}]],[[null]]]
      .map(components=>({...report,groups:[{...slide,components}]}))]){
    const html=render(bad);
    expect(html).toContain('Кнопка');
    expect(html).not.toContain('Связи деталей');
  }
});
