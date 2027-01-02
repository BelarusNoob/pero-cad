import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Opening,openingGroups} from '../../apps/frontend/src/app/work/Opening.js';
import {Toolbar} from '../../apps/frontend/src/app/work/Toolbar.js';
import type {LiveArtifact} from '../../apps/frontend/src/live/types.js';
import type {Motion} from '../../apps/frontend/src/artifacts.js';

const part:LiveArtifact['parts'][number]={id:'p',sourceId:'a',name:'Вставка',color:'#aabbcc',material:'МДФ',min:[0,0,0],max:[10,20,30]};
const door:Motion={id:'a',kind:'door',label:'Фасад',base:0,
  tracks:[{type:'hinge',partIds:['p'],angleDegrees:95,pivot:[0,0,0],axis:[0,1,0]}]};
const drawer:Motion={id:'b',kind:'drawer',label:'Фасад',base:0,
  tracks:[{type:'slide',partIds:['q','r'],offset:[0,0,490]}]};
const groups=(...motions:Motion[])=>openingGroups({parts:[part,{...part,id:'q'},{...part,id:'r'}],motions});
const noop=()=>{};
function tools(rows:ReturnType<typeof groups>,opened=new Set<string>()){
  return renderToStaticMarkup(createElement(Toolbar,{groups:rows,opened,grid:false,xray:true,measure:false,menu:null,
    move:noop,toggle:noop,onGrid:noop,onXray:noop,onMeasure:noop,onMotion:noop}));
}

it('прямое действие доступно для одной двери и меняется с её положением',()=>{
  const ready=tools(groups(door));
  for(const label of ['Рентген','Сетка','Приблизить','Отдалить','Размеры','Детали','Вид спереди','Исходный ракурс','Сведения об изделии','Открыть дверь'])
    expect(ready).toContain('aria-label="'+label+'"');
  expect(tools(groups(door),new Set(['a']))).toContain('Закрыть дверь');
  expect(tools(groups())).not.toContain('Открывание');
});

it('группа с неизвестной деталью и ящик без привязки не запускают движение по подписи и числу деталей',()=>{
  expect(groups({...door,tracks:[]})[0].reason).toBeTruthy();
  expect(groups({...door,tracks:[{...door.tracks[0],partIds:['unknown']}]})[0].reason).toBeTruthy();
  const blocked=tools(groups(drawer));
  expect(blocked).toContain('Открывание');
  expect(blocked).toContain('короб');
  expect(blocked).not.toContain('Открыть ящик');
});

it('различает совпадающие подписи, тип и ход, даёт поиск и не предлагает общий ход неподтверждённых групп',()=>{
  const rows=groups(door,drawer);
  expect(rows[0].reason).toBeUndefined();
  expect(rows[1].reason).toBeTruthy();
  const html=renderToStaticMarkup(createElement(Opening,{groups:rows,opened:new Set(['a']),onMotion:noop,onAll:noop,onParts:noop,onClose:noop}));
  for(const text of ['Фасад №1','Фасад №2','Поворот','Выдвижение','95°','490 мм','Найти деталь','Закрыть всё','короб'])expect(html).toContain(text);
  expect(html).not.toContain('Открыть всё');
});
