import {isDeepStrictEqual} from 'node:util';
import type {BoringAudit,BoringHole} from './boring-audit.js';

export type BoringSummary={
  coverage:BoringAudit['coverage'];expected:number;matched:number;
  face:number;edge:number;edgeWithBand:number;edgeWithoutBand:number;through:number;unknown:number;
};

const count=(n:number)=>Number.isSafeInteger(n)&&n>=0;
const positive=(n:number)=>count(n)&&n>0;

// Сторону определяет аудит геометрии, а не имя панели или направление в мировых осях.
function confirmed(h:BoringHole):h is Extract<BoringHole,{status:'matched'}>{
  if(h.status!=='matched'||!positive(h.panelId)||typeof h.through!=='boolean'||h.drillMode!==(h.through?1:2))return false;
  if(h.side==='face')return (h.face==='N+'||h.face==='N-')&&h.segment===null&&h.edgeBand===false;
  return h.side==='edge'&&['U+','U-','V+','V-'].includes(h.face)&&
    h.segment!==null&&count(h.segment)&&typeof h.edgeBand==='boolean';
}

export function boringSummary(audit:BoringAudit,expected:number):BoringSummary{
  const result:BoringSummary={coverage:'unavailable',expected:count(expected)?expected:0,
    matched:0,face:0,edge:0,edgeWithBand:0,edgeWithoutBand:0,through:0,unknown:0};
  result.unknown=Math.max(result.expected,audit.holes.length);
  if(!count(expected)||!audit.holes.length||audit.coverage==='unavailable')return result;

  // FastID общий для нескольких экземпляров. Номер оси уникален только у своего владельца.
  const axes=new Map<string,BoringHole|null>(),owners=new Map<number,number>();
  for(const h of audit.holes){
    if(!positive(h.ownerId)||!positive(h.fastId)||!count(h.holeIndex))continue;
    const previous=owners.get(h.ownerId);
    owners.set(h.ownerId,previous===undefined||previous===h.fastId?h.fastId:0);
    const key=h.ownerId+'/'+h.holeIndex,prior=axes.get(key);
    if(prior===undefined)axes.set(key,h);
    else if(!isDeepStrictEqual(prior,h))axes.set(key,null);
  }
  const panels=new Set<number>();
  for(const h of axes.values()){
    if(!h||!confirmed(h)||owners.get(h.ownerId)!==h.fastId)continue;
    panels.add(h.panelId);
    result.matched++;
    result[h.side]++;
    if(h.side==='edge')result[h.edgeBand?'edgeWithBand':'edgeWithoutBand']++;
    // Сквозное сверление уже вошло в одну из двух категорий по стороне входа.
    if(h.through)result.through++;
  }
  result.unknown-=result.matched;
  result.coverage=audit.coverage==='checked'&&expected===result.matched&&!result.unknown&&
    audit.matched===result.matched&&audit.through===result.through&&audit.banded===result.edgeWithBand&&
    audit.owners===owners.size&&positive(audit.panels)&&panels.size<=audit.panels?'checked':'partial';
  return result;
}
