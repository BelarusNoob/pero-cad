import { expect,it } from 'vitest';
import { revisionCharges } from '../../studio/agent/service.js';

it('связывает уточнения с результатом после ответа, оставляет сбои и отмены на самом изделии',()=>{
  const ends=[
    {kind:'end',jobId:'a',status:'questions'},
    {kind:'end',jobId:'b',status:'completed',revisionId:'r1'},
    {kind:'end',jobId:'c',status:'failed'},
    {kind:'end',jobId:'d',status:'questions',revisionId:'r1'},
    {kind:'progress',jobId:'e'},
    {kind:'end',jobId:'e',status:'completed',revisionId:'r2'},
    {kind:'end',jobId:'f',status:'cancelled'},
    {kind:'end',jobId:'g',status:'completed',revisionId:'r1'},
  ];
  expect([...revisionCharges(ends)]).toEqual([['a','r1'],['b','r1'],['d','r2'],['e','r2'],['g','r1']]);
});

it('не относит прерванные уточнения к другому результату или чужой редакции',()=>{
  expect([...revisionCharges([{kind:'end',jobId:'a',status:'questions'},
    {kind:'end',jobId:'b',status:'unknown'},{kind:'end',jobId:'c',status:'completed',revisionId:'r'}])]).toEqual([['c','r']]);
  expect([...revisionCharges([{kind:'end',jobId:'d',status:'questions',revisionId:'old'}])]).toEqual([]);
  expect([...revisionCharges([{kind:'end',jobId:'x',status:'questions',revisionId:'old'},
    {kind:'input',id:'switch',baseRevisionId:'branch'},{kind:'start',id:'switch',jobId:'y'},
    {kind:'end',jobId:'y',status:'completed',revisionId:'new'}])]).toEqual([['y','new']]);
});

it('привязка расходов определяется порядком исполнения, даже когда другая вкладка уже поставила ветку в очередь',()=>{
  const question={kind:'end',status:'questions',jobId:'ask'};
  const answer={kind:'end',jobId:'answer',status:'completed',revisionId:'r1'};
  const input={kind:'input',id:'switch',baseRevisionId:'older'};
  const start={kind:'start',id:'switch',jobId:'other'};
  const finish={kind:'end',jobId:'other',status:'completed',revisionId:'r2'};
  expect([...revisionCharges([question,input,answer,start,finish])])
    .toEqual([['ask','r1'],['answer','r1'],['other','r2']]);
  expect([...revisionCharges([input,question,start,finish])]).toEqual([['other','r2']]);
});
