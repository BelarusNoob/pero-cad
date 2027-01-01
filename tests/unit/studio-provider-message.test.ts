import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import type {ProviderIssue} from '../../studio/provider/issue.js';
import {Chat} from '../../apps/frontend/src/live/Chat.js';
import type {ChatProps,EventRow} from '../../apps/frontend/src/live/types.js';

const reasons:Record<ProviderIssue['kind'],RegExp>={
  authentication:/не принял данные для подключения/iu,access:/отказал.*доступ/iu,
  region:/регион/iu,quota:/исчерпан.*лимит|лимит.*исчерпан/iu,
  rate:/слишком много запросов/iu,context:/объём данных|объём.*диалога/iu,
  output:/длин.*ответ|ответ.*длин/iu,request:/отклонил запрос студии/iu,
  unavailable:/сервис ИИ.*недоступен/iu,timeout:/время ожидания|не ответил вовремя/iu,
  stream:/передача ответа.*прервалась/iu,network:/связь с сервисом ИИ/iu,
  invalid:/проверить ответ ИИ/iu,configuration:/настройк/iu,ledger:/расход/iu,
};
const secret='private-marker https://api.invalid Authorization: Bearer private-key';
function renderPage(status:EventRow['status'],issue?:unknown,saved=false,injected=false,paused=false){
  const events:EventRow[]=saved?[
    {kind:'start',seq:1,at:'',jobId:'before'},
    {kind:'end',seq:2,at:'',jobId:'before',status:'completed',revisionId:'known',answer:'Принято.'},
  ]:[];
  events.push({kind:'start',seq:3,at:'',jobId:'one'},
    {kind:'progress',seq:4,at:'',jobId:'one',activity:{type:'error',message:secret}},
    {kind:'end',seq:5,at:'',jobId:'one',status,issue,...(injected&&{answer:secret})} as EventRow);
  const props:ChatProps={events,itemId:'sample',active:false,sending:false,paused,pins:[],profiles:[],profile:'',
    onProfile:()=>{},onRemovePin:()=>{},onSend:async()=>{},onStop:()=>{},imageUrl:()=>'',
    onView:()=>{},onRevision:()=>{},version:saved?1:undefined};
  return renderToStaticMarkup(createElement(Chat,props));
}
const render=(...args:Parameters<typeof renderPage>)=>
  renderPage(...args).match(/<article class="lc-reply"[\s\S]*?<\/article>/gu)!.at(-1)!;
const text=(html:string)=>html.replace(/<[^>]*>/gu,' ').replace(/\s+/gu,' ').trim();
const unknown='Исход запроса неизвестен, повторно он не отправлялся.';

it('в приостановленном чате предлагает начать заново только при отсутствии сохранённых редакций',()=>{
  const page=(saved:boolean)=>renderPage('unknown',{kind:'network'},saved,true,true);
  const empty=page(false);
  expect(text(empty)).toContain('Работа приостановлена');
  expect(text(empty)).toContain(unknown);
  expect(text(empty)).not.toMatch(/сохранённ|редакции|private-marker/iu);
  expect(empty).toContain('>Начать заново</button>');
  expect(text(empty)).toMatch(/очеред/iu);
  const existing=page(true);
  expect(existing).not.toContain('Начать заново');
  expect(text(existing)).toContain('Чтобы начать с последней сохранённой редакции, отмените очередь.');
  expect(existing).toContain('>Отменить очередь</button>');
});

it('после неудачного старта не предлагает менять ещё не созданное изделие',()=>{
  for(const status of ['failed','unknown','cancelled'] as const){
    expect(renderPage(status,{kind:'network'})).toContain('placeholder="Напишите сообщение…"');
    expect(renderPage(status,{kind:'network'},true)).toContain('placeholder="Что изменить в изделии?"');
  }
});

it.each(Object.entries(reasons))('объясняет причину %s без технического текста и обещания несуществующей редакции',(kind,why)=>{
  const html=render('failed',{kind});
  expect(text(html)).toMatch(why);
  expect(text(html)).not.toMatch(/сохранённ|уточните задание|ошибка в задании|HTTP|private-|(?:^|[^\p{L}])ключ(?:$|[^\p{L}])|[·•]/iu);
  expect(html).not.toContain('href=');
});

it('показывает статус HTTP вторично и сохраняет смысл неизвестного исхода без повтора',()=>{
  const html=render('unknown',{kind:'timeout',httpStatus:504},true,true);
  expect(text(html)).toMatch(reasons.timeout);
  expect(text(html)).toContain(unknown);
  expect(html).toMatch(/<small[^>]*>HTTP 504<\/small>/u);
  expect(html).not.toMatch(/private-|api\.invalid|Authorization|Bearer|автоматически|повторить|<button/iu);
  expect(text(render('failed',{kind:'rate',httpStatus:429},true))).toContain('HTTP 429');
});

it('не раскрывает посторонний текст из отказа даже при повреждённой записи или неизвестном коде',()=>{
  for(const entry of [{kind:'network',message:secret},{kind:'__proto__',httpStatus:401},
    {kind:'constructor'},{kind:'unrecognized',httpStatus:503},{kind:'network',httpStatus:secret},
    {kind:'quota',httpStatus:200},{kind:'quota',httpStatus:600},{kind:'quota',httpStatus:418.5},null,secret]){
    const html=render('unknown',entry,false,true);
    expect(text(html)).toContain(unknown);
    expect(html).not.toMatch(/private-|api\.invalid|Authorization|Bearer|unrecognized|HTTP|__proto__/iu);
  }
  expect(render('failed',{kind:'network',httpStatus:502},false,true)).not.toContain('private-marker');
});

it('сохраняет прежние статусы и не относит отказ поставщика к отмене либо успешному ответу',()=>{
  expect(text(render('unknown'))).toBe('Связь прервалась. '+unknown);
  expect(text(render('failed',undefined,true))).toBe('Не удалось завершить задание. Вы можете продолжить с последней сохранённой редакции.');
  expect(text(render('cancelled',{kind:'quota',httpStatus:402},true,true))).toBe('Работа остановлена. Последняя сохранённая редакция доступна.');
  expect(text(render('failed'))).not.toContain('сохранённой редакции');
  expect(text(render('failed',undefined,false,true))).toBe('Не удалось завершить задание.');
  expect(text(render('cancelled'))).not.toContain('Последняя сохранённая редакция');
  expect(text(render('completed',{kind:'quota'}))).not.toMatch(/исчерпан|сервис ИИ/iu);
  expect(text(render('completed',undefined,false,true))).toContain('private-marker');
});
