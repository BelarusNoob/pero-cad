import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Measurements} from '../../apps/frontend/src/live/RunnerMeasurements';
import {readSites} from '../../apps/frontend/src/live/RunnerSites';

const sha256='d'.repeat(64),article='R-7';
const runner={maker:'Фабрика',article,drawers:1};
const joints={connections:2,owners:4,axes:6,runner,sha256};
const hardware={items:[{key:'private-key',maker:'Фабрика',article:'L-1',title:'Ручка',panel:'Фасад',axes:1}],
  axes:1,runner,sha256};
const receipt={maker:runner.maker,article,title:'Пробный',drawerKey:'private-drawer',status:'candidate' as const,
  minDepthMm:320,freeDepthMm:330,rows:[]};
const bare={receipts:[receipt],trial:{maker:runner.maker,article,sha256,drawerKeys:[receipt.drawerKey],meshes:8,runnerAxes:6}};
const sides=['left','right'];
const box={index:0,name:'Верхний <ящик>',
  clips:sides.flatMap(side=>[15.126,24,44].map(sideMm=>({side,sideMm,frontMm:38,apertureMm:4.7,wallMm:2.5,gapMm:0,onMaterial:true}))),
  rails:sides.flatMap(side=>[32,256].map(frontMm=>({side,frontMm,heightMm:110,panelMm:16,
    diameterMm:3,depthMm:8,markDiameterMm:6.2,axisOffsetMm:0.14,matched:true}))),
  hooks:sides.map(side=>({side,sideMm:26,bottomMm:9,diameterMm:6,depthMm:10,matched:true}))};
const report={sha256,article,releaseAllowed:false,drawers:[box],notes:['Сверьте исполнение механизма.']};
function render(value:unknown,base:Record<string,unknown>={hardware}){
  return renderToStaticMarkup(createElement(Measurements,{itemId:'item',jobId:'job',number:1,receipts:[],
    ...base,runnerSites:value}));
}
const text=(html:string)=>html.replace(/<[^>]*>/gu,' ').replace(/\s+/gu,' ').trim();
const summary=(html:string)=>text(html.match(/<summary[^>]*>Крепление направляющих[\s\S]*?<\/summary>/u)?.[0]??'');

it('отображает последнюю карту и при дополнении, и при снятии замера. Чужой отчёт не принимается',()=>{
  const source={sha256,article,drawers:2};
  const next={...report,drawers:[box,{...box,index:1}]};
  const previous={...report,drawers:next.drawers.map(d=>({...d,rails:[]}))};
  expect(readSites({...source,value:next})).toEqual(next);
  expect(readSites({...source,value:previous})).toEqual(previous);
  // При отзыве части прежней карты сотруднику нужны те же данные, что и агенту.
  expect([previous,next,previous].map(value=>readSites({...source,value})?.drawers[0].rails.length)).toEqual([0,4,0]);
  for(const bad of [{...next,sha256:'f'.repeat(64)},{...next,article:'other'},report,undefined,
    {...next,drawers:[box,{...box,index:1,clips:[]}]},
    {...next,drawers:[box,{...box,index:1,rails:[null]}]}])
    expect(readSites({...source,value:bad})).toBeUndefined();
});

it('отделяет отверстия в плитах от точек в клипсах и диаметра разметки в металле',()=>{
  const html=render(report);
  const title=summary(html);
  expect(title).toContain('Отверстий в плитах 6 из 6');
  expect(title).toContain('Точек на клипсах 6');
  expect(html).not.toMatch(/<details[^>]* open/u);
  const body=text(html);
  for(const s of ['Верхний &lt;ящик&gt;','Слева','Справа','Ø3 × 8','Ø6 × 10','Ø6,2','4,7','0,14','15,126',
    'Сверьте исполнение механизма.'])expect(body).toContain(s);
  expect(body).toContain('Точки в клипсах показывают проходы в самих фиксаторах.');
  expect(body).toContain('Присадку дна и крепёж нужно сверить отдельно.');
  expect(body).not.toMatch(/в дне.*нет|дно не просверлено/iu);
  expect(body).not.toMatch(/Ø4,7|отверстий в плитах 12|готово к выпуску|private-|axisOffsetMm|[·•]/iu);
  expect(html).not.toContain('<ящик>');
  expect(html.match(/<table/gu)).toHaveLength(3);
});

it('выводит только замеры текущего артикула, сборки и числа ящиков, включая вариант без дополнительного монтажа',()=>{
  for(const base of [{hardware},{joints},bare,{...bare,hardware,joints}]){
    expect(render(report,base).match(/Крепление направляющих/gu)).toHaveLength(1);
    for(const bad of [{...report,sha256:'f'.repeat(64)},{...report,article:'R-2'},{...report,releaseAllowed:true},
      {...report,drawers:[box,{...box,index:1}]},undefined])
      expect(render(bad,base)).not.toContain('Крепление направляющих');
  }
  expect(render(report,{hardware:{...hardware,runner:undefined}})).not.toContain('Крепление направляющих');
  expect(render(report,{...bare,hardware:{...hardware,sha256:'1'.repeat(64)}})).not.toContain('Крепление направляющих');
});

it('показывает раскладку 4 и 2, уточняет источник клипс и даёт один общий размер при разных смещениях',()=>{
  const drawer={...box,bottomThicknessMm:12.5,rails:box.rails.map((r,i)=>({...r,axisOffsetMm:i===0?0.31:0.14}))};
  const html=render({...report,drawers:[drawer]});
  const body=text(html);
  expect(body).toContain('Боковины корпуса, 4 отверстия');
  expect(body).toContain('Задняя стенка ящика, 2 отверстия');
  expect(body).toContain('Толщина дна 12,5 мм');
  expect(body).toContain('Присадку дна и крепёж нужно сверить отдельно.');
  expect(body).toContain('0,31 мм');
  expect(body).toContain('0,14 мм');
  expect(body.match(/Метка в металле Ø6,2/gu)).toHaveLength(1);
});

it('различает совпадения, точки вне плиты, отсутствующие данные и не выдаёт нулевую разметку за диаметр',()=>{
  const partial={...box,name:'',hooks:[],rails:[box.rails[0],{...box.rails[1],matched:false,markDiameterMm:0}],
    clips:[{...box.clips[0],onMaterial:false,gapMm:0.125}]};
  const html=render({...report,drawers:[partial]});
  expect(summary(html)).toContain('Отверстий в плитах 1 из 2');
  const body=text(html);
  for(const s of ['Ящик 1','Нет данных','Вне материала','Не совпадает','0,125'])expect(body).toContain(s);
  expect(body).not.toMatch(/Ø0|совпали все|разрешён выпуск/iu);
  const empty=render({...report,drawers:[{...box,rails:[],hooks:[],clips:[]}]});
  expect(summary(empty)).toMatch(/нет данных/iu);
  expect(summary(empty)).not.toContain('0 из 0');
});

it('показывает координаты и зазор до тысячных, смещение разметки до десятитысячных, сохраняя знак малых величин',()=>{
  const drawer={...box,
    rails:box.rails.map((r,i)=>({...r,axisOffsetMm:i===0 ? .0167 : .000092})),
    clips:box.clips.map((c,i)=>({...c,sideMm:7.175395,frontMm:6.99768,gapMm:i===0 ? .432527 : -.000305}))};
  const body=text(render({...report,drawers:[drawer]}));
  for(const part of ['7,175','6,998','Зазор до дна 0,433 мм','Смещение осей 0,0167 мм',
    'Смещение осей &lt;0,0001 мм','Выше низа дна на &lt;0,001 мм'])expect(body).toContain(part);
  expect(body).not.toMatch(/0,02 мм|0,000305|на 0 мм|ось 0 мм/iu);
});

it('разделяет одноимённые ящики по номеру, не принимает повреждённый отчёт и сохраняет остальную сводку',()=>{
  const two={hardware:{...hardware,runner:{...runner,drawers:2}}};
  const html=render({...report,drawers:[box,{...box,index:1}]},two);
  expect(summary(html)).toContain('Отверстий в плитах 12 из 12');
  expect(summary(html)).toContain('Точек на клипсах 12');
  expect(text(html)).toMatch(/Верхний &lt;ящик&gt; №1.*Верхний &lt;ящик&gt; №2/u);
  expect(render({...report,drawers:[box,box]},two)).not.toContain('Крепление направляющих');
  for(const bad of [null,{},[],{...box,index:-1},{...box,clips:[null]},{...box,rails:[{...box.rails[0],axisOffsetMm:-1}]},
    {...box,clips:[{...box.clips[0],onMaterial:'нет'}]},{...box,hooks:[{...box.hooks[0],depthMm:NaN}]}]){
    const hidden=render({...report,drawers:[bad]});
    expect(hidden).not.toContain('Крепление направляющих');
    expect(hidden).toContain('Ручка');
  }
});
