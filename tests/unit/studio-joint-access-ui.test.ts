import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Measurements} from '../../apps/frontend/src/live/RunnerMeasurements';

const joints={connections:2,owners:4,axes:10,sha256:'4'.repeat(64)};
const cup={entry:[559,69,53],diameterMm:15,depthMm:12,outward:[-1,0,0],axisBlocked:false};
const edge={
  panel:'Левая стенка ящика',panelId:25,ownerId:381,kind:'panel',matePanel:'Фасад',
  obstaclePanel:'Дно ящика',distanceMm:0,overlapMm:2.5,cup,
};
function render(issues:unknown[],coverage='checked'){
  const access={coverage,examined:8,issues};
  return renderToStaticMarkup(createElement(Measurements,{receipts:[],joints,access,itemId:'a',jobId:'b',number:1}));
}

it('в раскрытом доступе называет обе детали стыка и отдельно панель, перекрывшую край чашки',()=>{
  const html=render([edge]);
  const [outside,inside]=html.split('<details>');
  expect(outside).not.toContain('Дно ящика');
  expect(inside).toContain('Доступ к стяжкам');
  for(const sample of ['Чашка в панели «Левая стенка ящика»','Стык с панелью «Фасад»',
    'Ø15 мм','глубина 12 мм','«Дно ящика» перекрывает край чашки на 2,5 мм',
    'Ось затяжки проходит мимо этой панели','без учёта габаритов инструмента'])expect(inside).toContain(sample);
  expect(html).not.toMatch(/381|559|винт|можно затянуть|готово к производству|доступ свободен/i);
});

it('различает перекрытый вход чашки, препятствие на расстоянии и неизвестное положение оси',()=>{
  const blocked={...cup,axisBlocked:true};
  const direct=render([{...edge,overlapMm:7.5,cup:blocked}]);
  expect(direct).toContain('«Дно ящика» перекрывает вход в чашку на 7,5 мм');
  expect(direct).toContain('Перекрыта и ось затяжки');
  const remote=render([{...edge,obstaclePanel:'Дно корпуса',distanceMm:30,overlapMm:7.5,cup:blocked}]);
  expect(remote).toContain('«Дно корпуса»');
  expect(remote).toContain('30 мм от входа');
  expect(remote).not.toMatch(/вход в чашку перекрывает|перекрывает (вход|край)|7,5 мм/i);
  const unknown=render([{...edge,cup:{...cup,axisBlocked:null}}],'partial');
  expect(unknown).toContain('Проверка неполная');
  expect(unknown).toContain('на 2,5 мм');
  expect(unknown).not.toMatch(/проходит мимо|перекрыта и ось|ось свободна/i);
});

it('не смешивает видимость чашки и фурнитуру на оси с перекрытием панелью',()=>{
  const html=render([{...edge,kind:'front',cup:{...cup,axisBlocked:null}},
    {...edge,kind:'profile',distanceMm:0.43,cup:{...cup,axisBlocked:true}}]);
  expect(html).toContain('видна спереди');
  expect(html).toContain('На оси подхода фурнитура');
  expect(html).toContain('0,43 мм');
  expect(html).not.toMatch(/Дно ящика|перекрывает край|перекрывает вход|на 2,5 мм/i);
});

it('при неполных измерениях сохраняет понятное предупреждение без придуманных размеров',()=>{
  const previous={kind:'panel',panel:'Перегородка',panelId:5,ownerId:30,distanceMm:0};
  const html=render([previous,{...edge,matePanel:null,obstaclePanel:null,overlapMm:null,
    cup:{...cup,axisBlocked:null,diameterMm:0,depthMm:NaN}}],'partial');
  expect(html).toContain('Перегородка');
  expect(html).toContain('соседняя панель');
  expect(html).not.toMatch(/NaN|undefined|null|Ø0|на 0 мм|ось свободна|проходит мимо/i);
  expect(render([],'unavailable')).toContain('Проверка недоступна');
});

it('до раскрытия списка предупреждает о помехах на пути к пяти чашкам и считает каждую один раз',()=>{
  const remote=Array.from({length:5},(_,i)=>({...edge,ownerId:200+i,distanceMm:30}));
  const duplicate={...remote[0],distanceMm:22,obstaclePanel:'Перемычка'};
  const [outside,inside]=render([...remote,duplicate]).split('<details>');
  expect(outside).toContain('В закрытом положении панели могут мешать доступу к 5 чашкам.');
  expect(outside).not.toMatch(/перекрывает вход|вход в чашку перекрывает|затянуть нельзя|невозможно|Перемычка|Дно ящика/i);
  expect(inside).toContain('Перемычка');
  expect(inside).toContain('Дно ящика');
  const mixed=render([edge,remote[0],{...edge,kind:'profile',distanceMm:8},
    {...edge,kind:'front',distanceMm:9}]).split('<details>')[0];
  expect(mixed).toContain('к 1 чашке.');
  expect(mixed).toContain('Вход в чашку перекрывает соседняя панель (1)');
  expect(render([edge,{...edge,distanceMm:undefined}])).not.toContain('могут мешать доступу');
});

it('показывает неполную проверку стяжек без замечаний уже в свёрнутом виде и только один раз',()=>{
  const html=render([],'partial');
  const collapsed=html.split('</summary>')[0];
  expect(collapsed).toContain('Проверка неполная');
  expect(html.match(/Проверка неполная/g)).toHaveLength(1);
  expect(html).not.toMatch(/<details[^>]* open|могут мешать доступу|перекрывает соседняя панель/);
  expect(render([])).not.toContain('Проверка неполная');
  const item={maker:'Фабрика',article:'A1',title:'Скоба',panel:'Фасад',key:'slot',axes:2};
  const hardware={items:[item],axes:2,sha256:joints.sha256};
  const noJoints=renderToStaticMarkup(createElement(Measurements,{receipts:[],hardware,
    access:{coverage:'partial',examined:0,issues:[]},itemId:'a',jobId:'b',number:1}));
  expect(noJoints).not.toMatch(/Проверка неполная|Доступ к стяжкам/);
});
