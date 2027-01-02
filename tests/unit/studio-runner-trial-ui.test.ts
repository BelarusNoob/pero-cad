import {createElement} from 'react';
import type {ComponentProps} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Measurements} from '../../apps/frontend/src/live/RunnerMeasurements';

function pivotView(sites:unknown[],unverifiedPivotPairs?:number){
  const items=sites.map((pivot,i)=>({key:'slot-private-'+i,id:'part-private',maker:'Поставщик',article:'S-1',
    title:'Монтажный узел',panel:'Дверца',axes:5,pivot}));
  const hardware={items,axes:items.length*5,sha256:'c'.repeat(64),unverifiedPivotPairs};
  return renderToStaticMarkup(createElement(Measurements,{receipts:[],hardware,itemId:'a',jobId:'b',number:1}));
}

const pivot={support:'Левая стойка',edge:'left',fromTopMm:620,plateArticle:'PLAN-0',kinematicsProven:false};

it('показывает петли одной стороны вместе, от верха фасада вниз, и отмечает условность хода',()=>{
  const html=pivotView([pivot,{...pivot,fromTopMm:95.5}]);
  expect(html.match(/Монтажный узел/gu)).toHaveLength(1);
  for(const s of ['Дверца, 2 шт.','Отверстий 10','Слева','Левая стойка','От верха фасада','95,5 и 620 мм',
    'Ответная планка','PLAN-0','Поворот показан условно','Работа рычагов не подтверждена'])expect(html).toContain(s);
  expect(html).not.toMatch(/slot-private|part-private|kinematicsProven|fromTopMm|[·•]/u);
});

it('отмечает неполную проверку корпусов и не объявляет столкновение по одному совпадению габаритов',()=>{
  const sites=[pivot,{...pivot,fromTopMm:91}];
  const html=pivotView(sites,2);
  expect(html).toContain('Не удалось проверить, задевают ли петли друг друга');
  expect(html).toContain('Пар деталей без результата проверки 2');
  expect(html).not.toContain('Обнаружено пересечение');
  for(const n of [undefined,0,-1])expect(pivotView(sites,n)).not.toContain('Пар деталей без результата проверки');
});

it('различает петли на разных стойках, сторонах и планках даже с одинаковыми именами',()=>{
  const html=pivotView([pivot,{...pivot,edge:'right'},{...pivot,support:'Стойка <другая>'},
    {...pivot,plateArticle:'PLAN-2'},{...pivot,plateArticle:undefined},undefined]);
  expect(html.match(/Монтажный узел/gu)).toHaveLength(6);
  expect(html.match(/Ответная планка/gu)).toHaveLength(4);
  expect(html.match(/Поворот показан условно/gu)).toHaveLength(1);
  expect(html).toContain('Справа');
  expect(html).toContain('PLAN-2');
  expect(html).toContain('Стойка &lt;другая&gt;');
  expect(html).not.toMatch(/<другая>|undefined|null|[·•]/u);
});

it('не приписывает ручке или непроверенной позиции сведения о петле',()=>{
  const html=pivotView([undefined,undefined,null,{...pivot,kinematicsProven:true},{...pivot,edge:'top'},
    {...pivot,support:' '},{...pivot,fromTopMm:-5},{...pivot,fromTopMm:NaN},{...pivot,plateArticle:42}]);
  expect(html).toContain('Дверца, 2 шт.');
  expect(html).not.toMatch(/От верха фасада|Левая стойка|Поворот показан условно|PLAN-0|NaN|undefined/u);
});

it('считает комплект каждой установленной позиции без удвоения отверстий и без копирования исходного имени в разметку',()=>{
  const item={maker:'Поставщик',article:'A-1',title:'Монтажный узел',panel:'Фасад',key:'one',axes:2,
    catalogParts:[{name:'Лицевая часть',count:1,axes:0,mesh:true},
      {name:'Винт <короткий>',count:2,axes:1,mesh:false}]};
  const hardware={items:[item,{...item,key:'two'}],axes:4,sha256:'2'.repeat(64)};
  const html=renderToStaticMarkup(createElement(Measurements,{receipts:[],hardware,itemId:'a',jobId:'b',number:1}));
  expect(html).toContain('Состав в БАЗИСе');
  expect(html).toContain('Лицевая часть');
  expect(html).toContain('Винт &lt;короткий&gt;');
  expect(html).toContain('4 шт.');
  expect(html).toContain('Без 3D');
  expect(html.match(/Состав в БАЗИСе/gu)).toHaveLength(1);
  expect(html.match(/Отверстий 4/gu)).toHaveLength(1);
  expect(html).not.toContain('<короткий>');
  expect(html).not.toContain('Скачать B3D');
  const second={...item,key:'other',catalogParts:[item.catalogParts[0],{...item.catalogParts[1],count:1,axes:2}]};
  const split=renderToStaticMarkup(createElement(Measurements,
    {receipts:[],hardware:{...hardware,items:[item,second]},itemId:'a',jobId:'b',number:1}));
  expect(split.match(/Состав в БАЗИСе/gu)).toHaveLength(2);
  expect(split.match(/Винт &lt;короткий&gt;/gu)).toHaveLength(2);
  expect(split).not.toContain('4 шт.');
  for(const catalogParts of [[],[null],[{name:'Тело',count:1,axes:0,mesh:false}],
      [item.catalogParts[0],{...item.catalogParts[1],mesh:'нет'}],
      [item.catalogParts[0],{...item.catalogParts[1],count:0.5,axes:4}],
      [item.catalogParts[0],{...item.catalogParts[1],name:' '}],
      [{name:'Тело',count:1,axes:0,mesh:true},{name:'Ложный винт',count:4,axes:1,mesh:false}]]){
    const value={...hardware,items:[{...item,catalogParts}],axes:2};
    const invalid=renderToStaticMarkup(createElement(Measurements,{receipts:[],hardware:value,itemId:'a',jobId:'b',number:1}));
    expect(invalid).toContain('Монтажный узел');
    expect(invalid).not.toContain('Состав в БАЗИСе');
    expect(invalid).not.toContain('Ложный винт');
  }
});

const row={
  maker:'Завод',article:'S/360',title:'Фасад',drawerKey:'a',status:'candidate' as const,
  minDepthMm:370,freeDepthMm:380,rows:[],
};
const receipts=[row,{...row,drawerKey:'b'}];
const trial={
  maker:row.maker,article:row.article,drawerKeys:['a','b'],meshes:36,runnerAxes:12,sha256:'a'.repeat(64),
};
function render(data:unknown,entries:ComponentProps<typeof Measurements>['receipts']=receipts,boring?:unknown){
  const props={receipts:entries,trial:data,itemId:'a/b',jobId:'x?y',number:7,boring,onPreview:()=>{}};
  return renderToStaticMarkup(createElement(Measurements,props));
}

it('показывает сводку крепежа без дублирования скачивания при отсутствии замеров направляющих',()=>{
  const joints={connections:4,owners:11,axes:27,sha256:'1'.repeat(64)};
  const html=renderToStaticMarkup(createElement(Measurements,{receipts:[],joints,itemId:'a',jobId:'b',number:3}));
  expect(html).toContain('Сборка с крепежом');
  expect(html).not.toMatch(/download=|Скачать B3D|runners\/b3d/);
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
  for(const label of ['Скоба','S-1','Дверца справа','M-16','Сборка с фурнитурой',
    'Передавать в производство пока нельзя'])expect(html).toContain(label);
  expect(html).not.toContain('слот');
  expect(html).not.toMatch(/download=|Скачать B3D|runners\/b3d/);
});

it('объединяет установки на одной панели, оставляет замеры и показывает ограничения конкретного механизма',()=>{
  const base={maker:'Фабрика',article:'Y-19',title:'Штифт',panel:'Перегородка',id:'pin',axes:1};
  const items=[{...base,key:'s1'},{...base,key:'s2'},{...base,panel:'Боковина',key:'s3'}];
  const hardware={items,axes:3,sha256:'f'.repeat(64),joints:{connections:1,owners:2,axes:4},
    runner:{maker:'Механика',article:'Y-300',drawers:2,notes:['Проверить упоры.']}};
  const access={coverage:'checked',examined:1,issues:[]};
  const html=renderToStaticMarkup(createElement(Measurements,{receipts,hardware,access,boring:audit,itemId:'a/b',jobId:'x?y',number:7}));
  expect(html).not.toMatch(/download=|Скачать B3D|runners\/b3d/);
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
    const html=renderToStaticMarkup(createElement(Measurements,{receipts,hardware:{...good,...bad},itemId:'a',jobId:'b',number:7,onPreview:()=>{}}));
    expect(html).not.toContain('Показать в 3D');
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
  expect(render({...trial,runnerAxes:0,notes:['Только геометрия']})).toContain('Показать в 3D');
  expect(render({...trial,meshes:0,notes:['Только отверстия']})).toContain('Показать в 3D');
  expect(render({...trial,meshes:0,runnerAxes:0,notes:[]})).not.toContain('Показать в 3D');
});

it('предлагает один переход к модели из истории для всей выбранной группы одноимённых ящиков',()=>{
  const html=render({...trial,url:'https://example.test/other'},[{...row,article:'S/400'},...receipts]);
  expect(html.match(/Показать в 3D/g)).toHaveLength(1);
  expect(html).not.toMatch(/<a |download=|Скачать B3D|runners\/b3d/);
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
  expect(html).not.toContain('Показать в 3D');
  expect(html).toContain('Свободная глубина');
});

it('сохраняет данные измерений без ссылки для другой модели, чужого ящика или испорченной сборки',()=>{
  for(const entry of [undefined,null,{...trial,article:'S/430'},{...trial,maker:'Другой завод'},
    {...trial,drawerKeys:['a','a']},{...trial,drawerKeys:['a','foreign']},{...trial,drawerKeys:[]},
    {...trial,meshes:0},{...trial,runnerAxes:0},{...trial,sha256:'unknown'}]){
    const html=render(entry);
    expect(html).toContain('Свободная глубина');
    expect(html).not.toContain('Показать в 3D');
  }
});

it('находит выбранный ящик среди одноимённых по ключу и склоняет количество',()=>{
  const html=render({...trial,drawerKeys:['b'],meshes:18,runnerAxes:6});
  expect(html).toContain('1 ящик');
  expect(html).toMatch(/<button[^>]*role="combobox"[^>]*aria-label="Ящик"[^>]*value="b"[^>]*><span>Фасад №2<\/span>/);
  expect(html).toContain('aria-label="Артикул"');
  expect(html).not.toContain('<select');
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
  expect(html).toContain('Показать в 3D');
  expect(html.indexOf('Присадка в B3D')).toBeGreaterThan(html.indexOf('Показать в 3D'));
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
  // Вход в пласть не означает, что на торце этой панели нет ленты.
  expect(html).toContain('Через кромочную ленту');
  expect(html).not.toContain('Без кромки');
  expect(html).toContain('В пласть (широкую сторону)');
  expect(html).toContain('В торец');
  expect(html.match(/Передавать в производство/g)).toHaveLength(1);
});

it('различает неизвестную панель и причину неполной сверки, не присваивая неизвестным признакам «нет»',()=>{
  const missing={...hole,panel:null,panelId:null,side:null,effectiveDepthMm:null,through:null,edgeBand:null};
  const rows=[hole,...['ambiguous','outside','unsupported'].map(status=>({...missing,status}))];
  const html=render({...trial,runnerAxes:4},receipts,{coverage:'partial',expected:4,matched:1,through:0,banded:0,rows});
  for(const label of ['1 из 4','Несколько панелей','Вне панели','Не удалось проверить','Кромка неизвестна'])
    expect(html).toContain(label);
  expect(html.match(/Глухое/g)).toHaveLength(1);
  expect(html).not.toContain('Без кромки');
});

const breakdown={coverage:'checked',expected:5,matched:5,face:2,edge:3,edgeWithBand:1,edgeWithoutBand:2,through:2,unknown:0};
const edge={...hole,side:'edge'};
const counted={coverage:'checked',expected:5,matched:5,through:2,banded:1,summary:breakdown,
  rows:[{...hole,through:true},hole,{...edge,edgeBand:true},edge,{...edge,through:true}]};
function drilling(data:unknown){
  const html=render({...file,runnerAxes:5},receipts,data);
  return html.split('Присадка в B3D')[1]?.split('</details>')[0]??'';
}

it('отличает все входы в торец от сверления через наклеенную ленту и отдельно отмечает сквозные',()=>{
  const html=drilling(counted);
  expect(html).toContain('5 из 5');
  for(const [title,count] of [['В пласть (широкую сторону)',2],['В торец',3],
    ['Через кромочную ленту',1],['Без ленты',2],['Из всех отверстий сквозные',2]])
    expect(html).toContain('<dt>'+title+'</dt><dd>'+count+'</dd>');
  expect(html).toContain('Проёмы по контуру и выборки в подсчёт не входят');
  expect(html).not.toMatch(/через кромку 3|Без кромки/iu);
  const items=html.split('<tbody>')[1].split('</tr>');
  expect(items[0]).not.toMatch(/лент|кромк/iu);
  expect(items[2]).toContain('Через кромочную ленту');
  expect(items[3]).toContain('Без ленты');
  expect(drilling({...counted,summary:undefined})).toBe(html);
});

it('при частичных данных показывает только подтверждённое и не объявляет нули по незнакомым каналам',()=>{
  const missing={...edge,status:'outside',panel:null,panelId:null,side:null,effectiveDepthMm:null,through:null,edgeBand:null};
  const summary={coverage:'partial',expected:5,matched:1,face:1,edge:0,edgeWithBand:0,edgeWithoutBand:0,through:0,unknown:4};
  const html=drilling({...audit,summary,coverage:'partial',expected:5,matched:1,rows:[hole,missing],through:0,banded:0});
  expect(html).toContain('Проверка неполная');
  expect(html).toContain('<dt>В пласть (широкую сторону)</dt><dd>1</dd>');
  expect(html).toContain('<dt>Не удалось проверить</dt><dd>4</dd>');
  expect(html).not.toMatch(/<dd>0<|Все оси сопоставлены|Без ленты<\/span>/u);
  const unverified=drilling({coverage:'unavailable',expected:5,matched:0,rows:[],through:0,banded:0,
    summary:{...summary,coverage:'unavailable',matched:0,face:0,unknown:5}});
  expect(unverified).toContain('Проверка недоступна');
  expect(unverified).not.toMatch(/<dd>0<|0 из 5|Все оси сопоставлены/u);
});

it('не доверяет повреждённой сводке, несогласованным итогам или неустановленной стороне даже при полном числе строк',()=>{
  for(const bad of [
    ...[null,{}, {...breakdown,edge:4},{...breakdown,matched:3},{...breakdown,expected:6},{...breakdown,unknown:-1},
      {...breakdown,coverage:'partial',matched:4,face:1,unknown:1},{...breakdown,edgeWithBand:2,edgeWithoutBand:1},
      {...breakdown,face:3,edge:2,edgeWithoutBand:1},{...breakdown,through:1.5}].map(summary=>({...counted,summary})),
    {...counted,banded:2},{...counted,through:3},
    ...[{side:null},{through:null},{edgeBand:true}].map(patch=>({...counted,rows:[{...counted.rows[0],...patch},...counted.rows.slice(1)]})),
    {...counted,rows:[...counted.rows.slice(0,4),{...edge,through:true,edgeBand:null}]},
  ]){
    const html=drilling(bad);
    expect(html).toContain('Проверка неполная');
    expect(html).toContain('Стенка №55');
    expect(html).not.toMatch(/Все оси сопоставлены|<dd>|5 из 5/u);
  }
});

it('не приписывает неподтверждённому входу сторону, глубину в плите и наличие ленты по остаточным полям',()=>{
  const uncertain={...edge,status:'ambiguous',panel:null,panelId:null,effectiveDepthMm:2};
  const html=drilling({coverage:'partial',expected:1,matched:0,banded:0,through:0,rows:[uncertain]});
  const body=html.split('<tbody>')[1].split('</tbody>')[0];
  expect(body).toContain('Несколько панелей');
  expect(body).toContain('Глубина в панели неизвестна');
  expect(body).not.toMatch(/Без ленты|Глухое|Торец/u);
});

it('оставляет прежнюю карточку без отчёта, а недоступную проверку обозначает явно',()=>{
  const unavailable={coverage:'unavailable',expected:2,matched:0,through:0,banded:0,rows:[]};
  expect(render(file,receipts,unavailable)).toContain('Проверка недоступна');
  for(const invalid of [undefined,null,{...audit,rows:[null]},{...audit,expected:-1},{...audit,rows:[{...hole,depthMm:'bad'}]}])
    expect(render(file,receipts,invalid)).not.toContain('Присадка в B3D');
  expect(render(undefined,receipts,audit)).not.toContain('Присадка в B3D');
});
