import {expect,it} from 'vitest';
import {boringReport} from '../../studio/server/boring-report.js';
import {targetSummary} from '../../studio/agent/runner-trial.js';
import type {BoringAudit} from '../../studio/kernel/boring-audit.js';
import type {Snapshot} from '../../studio/agent/workspace.js';

const snapshot={result:{scene:{panels:[{id:'p',name:'Стенка'},{id:'r',name:'Задняя стенка'}]}}} as unknown as Snapshot;
const first={ownerId:1201,fastId:1591,holeIndex:0,status:'matched' as const,panelId:120,sourceId:'p',face:'N+' as const,
  entry:[0,0,0] as [number,number,number],direction:[0,0,1] as [number,number,number],drillMode:2,
  side:'face' as const,segment:null,effectiveDepthMm:2,depthMm:2,diameterMm:3,through:false,
  edgeBand:false,sideStockMm:4,farStockMm:10};
const report:BoringAudit={coverage:'checked',notes:['private'],owners:2,panels:2,matched:2,through:0,banded:0,holes:[
  first,{...first,ownerId:1202,panelId:121,sourceId:'r'}]};
const targets=new Map([[1201,'p'],[1202,'r']]);

it('сверяет каждую ось с выбранной панелью, а не только число совпавших отверстий',()=>{
  expect(targetSummary(report,targets)).toMatchObject({expected:2,matched:2,coverage:'checked',releaseAllowed:false});
  expect(targetSummary(report,new Map([[1201,'r'],[1202,'p']]))).toMatchObject({matched:0,coverage:'partial'});
  const twice={...report,holes:[first,first]};
  expect(targetSummary(twice,targets)).toMatchObject({coverage:'partial'});
  expect(targetSummary({...report,coverage:'unavailable',holes:[],matched:0},targets)).toMatchObject({coverage:'unavailable',matched:0});
  expect(JSON.stringify(targetSummary(report,targets))).not.toContain('private');
});

it('называет панели из этой редакции, не раскрывает служебный каталог и отмечает расхождение количества',()=>{
  const visible=boringReport(report,2,snapshot);
  expect(visible.rows.map(r=>r.panel)).toEqual(['Стенка','Задняя стенка']);
  expect(JSON.stringify(visible)).not.toMatch(/1591|private|entry|fastId/);
  expect(visible.coverage).toBe('checked');
  expect(boringReport(report,3,snapshot)).toMatchObject({coverage:'partial',expected:3,matched:2});
});
