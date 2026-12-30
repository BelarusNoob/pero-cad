import {it,expect} from 'vitest';
import {linkSheet} from '../../studio/kernel/panel-identity.js';
import type {PanelCard,PanelSheet} from '../../studio/kernel/panel-sheet-types.js';

const source=[{id:'a',name:'Первая'},{id:'b',name:'Вторая'}];
const panel:PanelCard={panelId:104,sourceId:'a',name:'Плита',material:'Дуб',thicknessMm:16,
  segmentCount:4,textureAngleRad:null,textureDirection:null,catalogHoles:1,edgeHoles:0,bands:[]};
const other={...panel,panelId:106,sourceId:'b',catalogHoles:2};
const sheet:PanelSheet={coverage:'checked',panels:[other,panel]};

it('показывает имена из этой редакции даже при обратном порядке и одинаковых названиях в файле',()=>{
  expect(linkSheet(sheet,source,3).panels.map(p=>p.name)).toEqual(['Вторая','Первая']);
  expect(sheet.panels.map(p=>p.name)).toEqual(['Плита','Плита']);
});

it('не сопоставляет панели без подтверждённых идентификаторов и проверяет число осей',()=>{
  const missing={coverage:'unavailable',panels:[]};
  expect(linkSheet(sheet,source,4)).toEqual(missing);
  expect(linkSheet(sheet,source.slice(0,1))).toEqual(missing);
  expect(linkSheet(sheet,[source[1],source[1]])).toEqual(missing);
  for(const item of [{...panel,sourceId:'unknown'},{...panel,sourceId:null},other,
    {...panel,panelId:106},{...panel,catalogHoles:null},{...panel,edgeHoles:null}])
    expect(linkSheet({...sheet,panels:[other,item]},source)).toEqual(missing);
  const partial=linkSheet({coverage:'partial',panels:[{...panel,catalogHoles:null},other]},source);
  expect(partial.coverage).toBe('partial');
  expect(partial.panels[0].catalogHoles).toBeNull();
});
