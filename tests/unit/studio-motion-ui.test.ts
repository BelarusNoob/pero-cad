import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import {Measurements} from '../../apps/frontend/src/live/RunnerMeasurements';

const ids={itemId:'demo-item',jobId:'demo-job',revisionId:'demo-revision',sha256:'a'.repeat(64)};
const hardware={items:[{maker:'Цех',article:'А1',title:'Ручка',key:'test',panel:'Фасад',axes:2}],
  axes:2,sha256:ids.sha256};

it('в отчёте сборки даёт проверить открывание по кнопке, без автоматического запроса',()=>{
  const send=vi.fn();
  vi.stubGlobal('fetch',send);
  try{
    const props={...ids,receipts:[],number:1,hardware,onPreview:vi.fn(),showing:true};
    const html=renderToStaticMarkup(createElement(Measurements,props));
    expect(html).toContain('Показать в 3D');
    expect(html.match(/Проверить открывание/gu)).toHaveLength(1);
    expect(html).not.toMatch(/Пересечений не найдено|Открывание проверено|demo-job|demo-revision/);
    expect(send).not.toHaveBeenCalled();
    const sketch=renderToStaticMarkup(createElement(Measurements,{...props,hardware:undefined}));
    expect(sketch).not.toContain('Проверить открывание');
  }finally{vi.unstubAllGlobals();}
});
