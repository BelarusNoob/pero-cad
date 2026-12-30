import {createElement} from 'react';
import type {ComponentProps} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Measurements} from '../../studio/src/live/RunnerMeasurements';

const row={
  maker:'Завод',article:'S/360',title:'Фасад',drawerKey:'a',status:'candidate' as const,
  minDepthMm:370,freeDepthMm:380,rows:[],
};
const receipts=[row,{...row,drawerKey:'b'}];
const trial={
  maker:row.maker,article:row.article,drawerKeys:['a','b'],meshes:36,runnerAxes:12,sha256:'a'.repeat(64),
};
function render(data:unknown,entries:ComponentProps<typeof Measurements>['receipts']=receipts,boring?:unknown){
  const props={receipts:entries,trial:data,itemId:'a/b',jobId:'x?y',number:7,boring};
  return renderToStaticMarkup(createElement(Measurements,props));
}

it('показывает сводку крепежа и ссылку даже при отсутствии замеров направляющих',()=>{
  const joints={connections:4,owners:11,axes:27,sha256:'1'.repeat(64)};
  const html=renderToStaticMarkup(createElement(Measurements,{receipts:[],joints,itemId:'a',jobId:'b',number:3}));
  expect(html).toContain('Скачать B3D с крепежом');
  expect(html).toContain('/jobs/b/runners/b3d');
  expect(html).toContain('11');
  expect(html).toContain('27');
  expect(html).toContain('Передавать в производство пока нельзя');
  expect(html).not.toContain('Замеры направляющих');
});

it('различает совпадение осей, затруднённый доступ, видимость чашек и дрейф старой двери',()=>{
  const joints={connections:4,owners:11,axes:27,sha256:'1'.repeat(64)};
  const access={coverage:'partial',examined:5,implicitRotation:true,issues:[
    {kind:'front',panel:'Цоколь',panelId:4,ownerId:29},
    {kind:'profile',panel:'Дно',panelId:8,ownerId:30},
    {kind:'panel',panel:'Стенка',panelId:9,ownerId:31},
  ]};
  const html=renderToStaticMarkup(createElement(Measurements,{receipts:[],joints,access,itemId:'a',jobId:'b',number:3}));
  for(const sample of ['Доступ к стяжкам','Проверка неполная','Цоколь','Дно','Стенка','видна спереди',
    'фурнитура','соседняя панель','сдвиг двери','БАЗИСе 10'])expect(html).toContain(sample);
});

it('показывает артикул, панель и присадку общего файла для разной фурнитуры',()=>{
  const item={maker:'Мастерская',article:'S-1',title:'Скоба',panel:'Дверца справа',key:'slot',axes:2};
  const hardware={items:[item],axes:2,sha256:'2'.repeat(64),joints:{connections:4,owners:8,axes:16},
    runner:{maker:'Лаборатория',article:'M-16',drawers:1}};
  const html=renderToStaticMarkup(createElement(Measurements,{receipts:[],hardware,itemId:'a',jobId:'b',number:3}));
  for(const label of ['Скоба','S-1','Дверца справа','M-16','Скачать B3D с фурнитурой','/jobs/b/runners/b3d',
    'Передавать в производство пока нельзя'])expect(html).toContain(label);
  expect(html).not.toContain('слот');
  expect(html.match(/download=/g)).toHaveLength(1);
});

it('объединяет установки на одной панели, оставляет замеры и показывает ограничения конкретного механизма',()=>{
  const base={maker:'Фабрика',article:'Y-19',title:'Штифт',panel:'Перегородка',id:'pin',axes:1};
  const items=[{...base,key:'s1'},{...base,key:'s2'},{...base,panel:'Боковина',key:'s3'}];
  const hardware={items,axes:3,sha256:'f'.repeat(64),joints:{connections:1,owners:2,axes:4},
    runner:{maker:'Механика',article:'Y-300',drawers:2,notes:['Проверить упоры.']}};
  const access={coverage:'checked',examined:1,issues:[]};
  const html=renderToStaticMarkup(createElement(Measurements,{receipts,hardware,access,boring:audit,itemId:'a/b',jobId:'x?y',number:7}));
  expect(html.match(/download=/g)).toHaveLength(1);
  expect(html).toContain('href="studio-api/items/a%2Fb/jobs/x%3Fy/runners/b3d"');
  for(const name of ['Перегородка','Боковина','Фабрика','Y-19','Y-300','2 шт.','Присадка в B3D',
    'Доступ к стяжкам','Проверить упоры.','Свободная глубина'])expect(html).toContain(name);
  expect(html).not.toMatch(/клипс|зацеп|s1|s2|s3/i);
  expect(html).not.toContain(hardware.sha256);
});

it('не создаёт ссылку по повреждённой ведомости фурнитуры, сохраняет остальные замеры',()=>{
  const item={maker:'Завод',article:'987',title:'Кнопка',id:'button',panel:'Ящик',key:'one',axes:1};
  const good={items:[item],axes:1,sha256:'e'.repeat(64)};
  for(const bad of [{items:[]},{items:[null]},{items:[item,item],axes:2},{axes:7},{sha256:'bad'},
    {items:[{...item,panel:7}]},{runner:{drawers:1}},{joints:{owners:1}}]){
    const html=renderToStaticMarkup(createElement(Measurements,{receipts,hardware:{...good,...bad},itemId:'a',jobId:'b',number:7}));
    expect(html).not.toContain('/runners/b3d');
    expect(html).toContain('Свободная глубина');
  }
});

it('оставляет прежние предупреждения в архиве и показывает новые примечания у направляющих',()=>{
  const html=render({...trial,notes:['Проверить загрузку.']});
  expect(html).toContain('Проверить загрузку.');
  expect(html).not.toMatch(/клипс|зацеп/i);
  expect(render(trial)).toContain('Клипсы');
});

it('отличает явное отсутствие присадки или сеток в новом паспорте от повреждённой выдачи',()=>{
  expect(render({...trial,runnerAxes:0,notes:['Только геометрия']})).toContain('Скачать B3D');
  expect(render({...trial,meshes:0,notes:['Только отверстия']})).toContain('Скачать B3D');
  expect(render({...trial,meshes:0,runnerAxes:0,notes:[]})).not.toContain('Скачать B3D');
});

it('показывает один примерочный файл для редакции и всей выбранной группы одноимённых ящиков',()=>{
  const html=render({...trial,url:'https://example.test/other'},[{...row,article:'S/400'},...receipts]);
  expect(html).toContain('href="studio-api/items/a%2Fb/jobs/x%3Fy/runners/b3d"');
  expect(html.match(/<a /g)).toHaveLength(1);
  expect(html).toContain('download=');
  expect(html).toContain('Скачать B3D для примерки');
  expect(html).toContain('Редакция 7');
  expect(html).toContain('2 ящика');
  expect(html).toContain('Клипсы');
  expect(html).toContain('зацеп');
  expect(html).toContain('БАЗИС');
  expect(html).toContain('Передавать в производство пока нельзя');
  expect(html).not.toContain('example.test');
  expect(html).not.toContain(trial.sha256);
});

it('не выдаёт общую сборку, если один из её ящиков не подходит',()=>{
  const html=render(trial,[row,{...row,drawerKey:'b',status:'blocked'}]);
  expect(html).not.toContain('/runners/b3d');
  expect(html).toContain('Свободная глубина');
});

it('сохраняет данные измерений без ссылки для другой модели, чужого ящика или испорченной сборки',()=>{
  for(const entry of [undefined,null,{...trial,article:'S/430'},{...trial,maker:'Другой завод'},
    {...trial,drawerKeys:['a','a']},{...trial,drawerKeys:['a','foreign']},{...trial,drawerKeys:[]},
    {...trial,meshes:0},{...trial,runnerAxes:0},{...trial,sha256:'unknown'}]){
    const html=render(entry);
    expect(html).toContain('Свободная глубина');
    expect(html).not.toContain('/runners/b3d');
  }
});

it('находит выбранный ящик среди одноимённых по ключу и склоняет количество',()=>{
  const html=render({...trial,drawerKeys:['b'],meshes:18,runnerAxes:6});
  expect(html).toContain('1 ящик');
  expect(html).toMatch(/<option[^>]*value="b"[^>]*selected[^>]*>Фасад №2/);
});

const hole={panel:'Стенка',panelId:55,status:'matched',side:'face',diameterMm:2.5,
  depthMm:2.5,effectiveDepthMm:2.5,through:false,edgeBand:false};
const audit={coverage:'checked',expected:2,matched:2,through:1,banded:1,
  rows:[hole,{...hole,panelId:56,side:'edge',diameterMm:8,depthMm:20,effectiveDepthMm:18,through:true,edgeBand:true}]};
const file={...trial,runnerAxes:2};

it('показывает свёрнутую карту присадки для всей сборки, различая одноимённые панели по ID',()=>{
  const html=render(file,receipts,audit);
  expect(html).toMatch(/<details[^>]*><summary[^>]*>.*Присадка в B3D/);
  expect(html).not.toMatch(/<details[^>]* open/);
  expect(html.indexOf('Присадка в B3D')).toBeGreaterThan(html.indexOf('Скачать B3D'));
  expect(html).toContain('2 из 2');
  expect(html).toContain('всей сборки');
  expect(html).toContain('номинальн');
  expect(html).toContain('Стенка №55');
  expect(html).toContain('Стенка №56');
  expect(html).toContain('Пласть');
  expect(html).toContain('Торец');
  expect(html).toContain('Ø2,5 × 2,5');
  expect(html).toContain('Ø8 × 20');
  expect(html).toContain('В панели 18 мм');
  expect(html).toContain('Сквозное');
  expect(html).toContain('Глухое');
  expect(html).toContain('С кромкой');
  expect(html).toContain('Без кромки');
  expect(html.match(/Передавать в производство/g)).toHaveLength(1);
});

it('различает неизвестную панель и причину неполной сверки, не присваивая неизвестным признакам «нет»',()=>{
  const missing={...hole,panel:null,panelId:null,side:null,effectiveDepthMm:null,through:null,edgeBand:null};
  const rows=[hole,...['ambiguous','outside','unsupported'].map(status=>({...missing,status}))];
  const html=render({...trial,runnerAxes:4},receipts,{coverage:'partial',expected:4,matched:1,through:0,banded:0,rows});
  for(const label of ['1 из 4','Несколько панелей','Вне панели','Не удалось проверить','Кромка неизвестна'])
    expect(html).toContain(label);
  expect(html.match(/Глухое/g)).toHaveLength(1);
  expect(html.match(/Без кромки/g)).toHaveLength(1);
});

it('оставляет прежнюю карточку без отчёта, а недоступную проверку обозначает явно',()=>{
  const unavailable={coverage:'unavailable',expected:2,matched:0,through:0,banded:0,rows:[]};
  expect(render(file,receipts,unavailable)).toContain('Проверка недоступна');
  for(const invalid of [undefined,null,{...audit,rows:[null]},{...audit,expected:-1},{...audit,rows:[{...hole,depthMm:'bad'}]}])
    expect(render(file,receipts,invalid)).not.toContain('Присадка в B3D');
  expect(render(undefined,receipts,audit)).not.toContain('Присадка в B3D');
});
