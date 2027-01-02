import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it,expect} from 'vitest';
import {WorkState,StopDialog,stopTarget} from '../../apps/frontend/src/app/work/WorkState.js';
import {errorText,RequestError} from '../../apps/frontend/src/app/data/client.js';
import type {EventRow} from '../../apps/frontend/src/live/types.js';

const noop=()=>{};
it('показывает фактический этап, варианты уточнения, недоступность паузы и переход к модели',()=>{
  const props={active:true,queue:false,onQueue:noop};
  for(const [stage,text] of [['shape','форма'],['runners','направляющие'],['joints','крепёж'],['hardware','фурнитура']] as const){
    const html=renderToStaticMarkup(createElement(WorkState,{...props,stage,onShowModel:noop}));
    for(const word of [text,'Сейчас','В очередь','Пауза по запросу пока недоступна','Открыть модель'])expect(html).toContain(word);
  }
  const none=renderToStaticMarkup(createElement(WorkState,{...props,active:false}));
  expect(none).toBe('');
});
it('остановка относится к текущему ходу, продолжение журнала не подтверждает остановку следующего',()=>{
  const start:EventRow={kind:'start',seq:1,at:'',jobId:'one'};
  const events=[start,{...start,kind:'progress' as const,seq:2}];
  expect(stopTarget(events)).toEqual(stopTarget([start]));
  expect(stopTarget([...events,{...start,seq:3,kind:'end'}])).not.toEqual(stopTarget(events));
  const html=renderToStaticMarkup(createElement(StopDialog,{discard:true,commands:['Новая ручка','Другая ножка'],onCancel:noop,onConfirm:noop}));
  expect(html).toContain('Отмена');
  expect(html).toContain('Новая ручка');
  expect(html).toContain('Другая ножка');
});
it('объясняет ошибки запроса без текста от неизвестного сервиса',()=>{
  for(const [code,part] of [[400,'Проверьте'],[401,'Войдите'],[403,'недоступно'],[404,'недоступно'],
    [409,'изменил'],[413,'размер'],[422,'прочитать'],[503,'позже']] as const){
    const reason=errorText(new RequestError(code,'private-marker'));
    expect(reason).not.toContain('private-marker');
    expect(reason).toContain(part);
  }
});
