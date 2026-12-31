import {expect,it} from 'vitest';
import type {Snapshot} from '../../studio/agent/workspace.js';
import type {BoringAudit,BoringHole} from '../../studio/kernel/boring-audit.js';
import {boringSummary} from '../../studio/kernel/boring-summary.js';
import {boringReport} from '../../studio/server/boring-report.js';

const snapshot={result:{scene:{panels:[{id:'door',name:'Фасад'},{id:'wall',name:'Стенка'}]}}} as unknown as Snapshot;
type Match=Extract<BoringHole,{status:'matched'}>;
const face:Match={
  ownerId:701,fastId:99,holeIndex:0,status:'matched',entry:[30,40,0],direction:[0,0,1],
  diameterMm:4,depthMm:18,drillMode:1,panelId:120,sourceId:'door',face:'N-',side:'face',
  segment:null,effectiveDepthMm:18,through:true,edgeBand:false,sideStockMm:28,farStockMm:0,
};
const edge:Match={...face,holeIndex:1,panelId:121,sourceId:'wall',face:'U+',side:'edge',
  entry:[100,12,8],direction:[-1,0,0],depthMm:8,effectiveDepthMm:8,drillMode:2,
  segment:0,through:false,edgeBand:true,sideStockMm:6,farStockMm:92};
const free:Match={...edge,ownerId:702,fastId:98,holeIndex:0,face:'V-',segment:3,edgeBand:false,
  entry:[20,0,9],direction:[0,1,0],depthMm:60,effectiveDepthMm:60,drillMode:1,through:true,farStockMm:0};
function fixture():BoringAudit{
  return {coverage:'checked',owners:2,panels:2,matched:3,through:2,banded:1,
    holes:[face,edge,free],notes:[]};
}

it('показывает в API сверления в пласть и в торец, сквозные входят в эти же количества',()=>{
  const audit=fixture(),original=structuredClone(audit);
  const report=boringReport(audit,3,snapshot);
  expect(report).toMatchObject({coverage:'checked',expected:3,matched:3,through:2,banded:1});
  expect(report.rows.map(row=>row.panel)).toEqual(['Фасад','Стенка','Стенка']);
  expect(report.summary).toEqual({coverage:'checked',expected:3,matched:3,face:1,edge:2,
    edgeWithBand:1,edgeWithoutBand:1,through:2,unknown:0});
  expect(audit).toEqual(original);
});

it('считает неподтверждённые или недостающие оси отдельно и не придумывает сторону входа',()=>{
  const unknown:BoringHole={...face,status:'ambiguous',panelId:null,sourceId:null,face:null,side:null,
    segment:null,effectiveDepthMm:null,through:null,edgeBand:null,sideStockMm:null,farStockMm:null};
  for(const status of ['ambiguous','unsupported','outside'] as const){
    const sample={...fixture(),holes:[{...unknown,status},edge,free],matched:2,through:1};
    expect(boringSummary(sample,4)).toEqual({coverage:'partial',expected:4,matched:2,face:0,edge:2,
      edgeWithBand:1,edgeWithoutBand:1,through:1,unknown:2});
  }
  expect(boringSummary(fixture(),2)).toMatchObject({coverage:'partial',matched:3,unknown:0});
  expect(boringSummary({...fixture(),coverage:'partial'},3)).toMatchObject({coverage:'partial',matched:3,unknown:0});
});

it('не складывает повторы одного сверления и не выбирает произвольно из конфликтующих строк',()=>{
  const source=fixture();
  const duplicate={...source,holes:[face,edge,free,{...edge}],matched:4,banded:2};
  expect(boringSummary(duplicate,4)).toMatchObject({coverage:'partial',matched:3,face:1,edge:2,edgeWithBand:1,unknown:1});
  const conflict={...source,holes:[face,edge,free,{...edge,edgeBand:false}]};
  const result=boringSummary(conflict,4);
  expect(result).toMatchObject({coverage:'partial',matched:2,face:1,edge:1,edgeWithBand:0,unknown:2});
  expect(boringSummary({...conflict,holes:[...conflict.holes].reverse()},4)).toEqual(result);
});

it('сверяет итоги с детализацией и не принимает неполную запись за торец без ленты',()=>{
  for(const wrong of [{side:'face'},{face:'N+'},{segment:null},{edgeBand:null},{through:null},{drillMode:1}]){
    const bad=Object.assign({...edge},wrong);
    expect(boringSummary({...fixture(),holes:[face,bad,free]},3)).toEqual({
      coverage:'partial',expected:3,matched:2,face:1,edge:1,edgeWithBand:0,edgeWithoutBand:1,through:2,unknown:1,
    });
  }
  const audit={...fixture(),matched:1,banded:3,through:0};
  const visible=boringReport(audit,3,snapshot);
  expect(visible).toMatchObject({coverage:'partial',matched:3,banded:3,through:0});
  expect(visible.summary).toEqual({coverage:'partial',expected:3,matched:3,face:1,edge:2,
    edgeWithBand:1,edgeWithoutBand:1,through:2,unknown:0});
});

it('не считает проёмы и пазы из контуров при отсутствии каталожных сверлений',()=>{
  const audit:BoringAudit={coverage:'unavailable',panels:1,owners:0,matched:0,through:0,banded:0,notes:[],holes:[]};
  const shape={result:{scene:{panels:[{id:'door',name:'Фасад',contours:[[],[{type:'circle',center:[20,20],radius:12}]],
    holes:[{name:'Выборка',center:[50,50],diameter:6,depth:3,face:'min'}]}]}}} as unknown as Snapshot;
  const empty={coverage:'unavailable',expected:0,matched:0,face:0,edge:0,edgeWithBand:0,edgeWithoutBand:0,through:0,unknown:0};
  expect(boringReport(audit,0,shape).summary).toEqual(empty);
  expect(boringSummary(audit,2)).toEqual({...empty,expected:2,unknown:2});
  expect(boringSummary({...fixture(),coverage:'unavailable'},3)).toEqual({...empty,expected:3,unknown:3});
});
