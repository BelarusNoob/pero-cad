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
function render(data:unknown,entries:ComponentProps<typeof Measurements>['receipts']=receipts){
  const props={receipts:entries,trial:data,itemId:'a/b',jobId:'x?y',number:7};
  return renderToStaticMarkup(createElement(Measurements,props));
}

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
