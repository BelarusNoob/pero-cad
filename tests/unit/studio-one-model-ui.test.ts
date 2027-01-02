import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Canvas} from '../../apps/frontend/src/live/Canvas.js';
import {Chat} from '../../apps/frontend/src/live/Chat.js';
import {transferPartState} from '../../apps/frontend/src/scene/screen-capture.js';
import type {CanvasProps,ChatProps,LiveArtifact} from '../../apps/frontend/src/live/types.js';

const artifact: LiveArtifact = {
  title:'Комод',sha256:'a'.repeat(64),b3d:'',glb:'AA==',issues:[],bounds:{min:[0,0,0],max:[600,720,400]},
  motions:[{id:'m',kind:'drawer',label:'Ящик',base:0,tracks:[]}],sourceFormat:'b3d',
  parts:[{id:'b3d-1',sourceId:'front',name:'Фасад',material:'МДФ',color:'#ededed',min:[0,0,0],max:[600,360,18]}],
};
const target={jobId:'j1',revisionId:'r1'};
const url='studio-api/items/item/jobs/j1/runners/b3d';
const props:CanvasProps={
  artifact,itemId:'item',revisionId:'r1',dark:false,loading:false,active:false,
  revisions:[{id:'r1',jobId:'j1',parentId:null,seq:4}],
  onRevision:()=>{},onPin:()=>{},chatHidden:false,onToggleChat:()=>{},
};
const render=(extra:Partial<CanvasProps>)=>renderToStaticMarkup(createElement(Canvas,{...props,...extra}));

it('при смене файла той же редакции переносит видимость только по однозначным ID программы и завершает замер',()=>{
  const part=(n:number,sourceId='b3d-'+n)=>({...artifact.parts[0],id:'b3d-'+n,sourceId});
  const before={...artifact,parts:[part(1,'face'),part(2,'shelf'),part(3),part(4),part(5,'missing')]};
  // В новой сборке номер старой ручки заняла крышка, номера двух панелей поменялись.
  const after={...before,sha256:'b'.repeat(64),parts:[part(3,'top'),part(4),part(9,'face'),part(8,'shelf')]};
  const state={hiddenIds:new Set(['b3d-1','b3d-3','b3d-5']),transparentIds:new Set(['b3d-2','b3d-4']),
    measuredIds:new Set(['b3d-3','b3d-1'])};
  expect(transferPartState(before,{...before},state)).toBe(state);
  expect(transferPartState(before,after,state)).toEqual({
    hiddenIds:new Set(['b3d-9']),transparentIds:new Set(['b3d-8']),measuredIds:new Set(),
  });
  const ambiguousBefore={...before,parts:[...before.parts,part(6,'face')]};
  const ambiguousAfter={...after,parts:[...after.parts,part(7,'shelf')]};
  expect(transferPartState(ambiguousBefore,ambiguousAfter,state)).toEqual({
    hiddenIds:new Set(),transparentIds:new Set(),measuredIds:new Set(),
  });
  expect(state.measuredIds.size).toBe(2);
});

it('доступ к истории сохраняется, прежняя ссылка и монтаж не разрешают выдачу без ревью',()=>{
  const legacy={downloadUrl:url};
  const ready=render({...legacy,assembly:{ref:target,label:'№1',showing:true,loading:false}});
  expect(ready).not.toMatch(/download=|runners\/b3d|Скачать B3D/);
  expect(ready).toContain('Подготовить к производству');
  expect(ready).toContain('независим');
  expect(ready).toContain('Ссылка для клиента');
  expect(ready).toContain('aria-label="Версия 1"');
  expect(ready).not.toMatch(/Вид редакции|lc-assembly-switch|Эскиз|монтажную копию/);
  expect(render({active:true})).not.toContain('download=');
  expect(render({artifact:null,loading:true,...legacy})).not.toContain('download=');
  expect(render({...legacy,assembly:{ref:target,label:'№1',showing:false,loading:true}})).not.toContain('download=');
});

const stages={shape:'Собрана форма',runners:'Добавлены направляющие',joints:'Добавлен крепёж',hardware:'Добавлена фурнитура'};
for(const stage of Object.keys(stages) as (keyof typeof stages)[]){
  it('показывает промежуточный результат без скачивания и переключателя. '+stages[stage],()=>{
    const working={stage,jobId:'j2',checkpointSeq:12};
    const html=render({working,active:true,revisionId:'draft'});
    expect(html).toContain(stages[stage]);
    expect(html).not.toMatch(/download=|Вид редакции|lc-assembly-switch|lc-spin|Готово к производству/);
    for(const label of ['Детали','Размеры','Рентген','Сведения о модели','Версии'])
      expect(html).toContain('aria-label="'+label+'"');
    // В исходном примере у ящика нет ни дорожек, ни привязки фасада к коробу.
    expect(html).toContain('Открывание');
    expect(html).toContain('короб');
    expect(html).not.toContain('Открыть ящик');
    const first=render({working,active:true,revisions:[],revisionId:'draft'});
    expect(first).toContain(stages[stage]);
    expect(first).not.toContain('Скачать B3D');
  });
}

it('оставляет предупреждение проверки доступным во время работы',()=>{
  const geometryReview={coverage:'checked' as const,examined:1,notes:[],
    findings:[{kind:'overlap' as const,partIds:['a','b'] as [string,string],volumeMm3:10}]};
  const html=render({working:{stage:'joints',jobId:'j1',checkpointSeq:7},artifact:{...artifact,geometryReview},active:true});
  expect(html).toContain('Добавлен крепёж');
  expect(html).toContain('1 замечание');
});

it('в просмотре остаются загрузка файла и обычные инструменты осмотра',()=>{
  const html=render({viewer:true,openFile:()=>{},revisions:[],artifact:{...artifact,sourceFormat:'skp'}});
  for(const label of ['Открыть файл','Рентген','Размеры'])expect(html).toContain('aria-label="'+label+'"');
  expect(html).not.toMatch(/Скачать B3D|Эскиз|Вид редакции|Добавлена фурнитура/);
});

it('различает два варианта в истории одной редакции, не дублирует скачивание',()=>{
  const chat:ChatProps={itemId:'item',profiles:[],profile:'test',active:false,sending:false,pins:[],version:1,
    onSend:async()=>{},onView:()=>{},onRevision:()=>{},onStop:()=>{},onProfile:()=>{},onRemovePin:()=>{},
    onPreview:()=>{},imageUrl:()=>'',events:['j1','j2'].map((jobId,i)=>({
      seq:i+1,at:'',kind:'end',jobId,status:'completed',revisionId:'r1',hasAssembly:true,
    }))};
  const html=renderToStaticMarkup(createElement(Chat,chat));
  expect(html).toContain('Открыть вариант №1 редакции 1');
  expect(html).toContain('Открыть вариант №2 редакции 1');
  expect(html.match(/Сборка и присадка/g)).toHaveLength(2);
  expect(html).not.toMatch(/download=|Скачать B3D/);
});
