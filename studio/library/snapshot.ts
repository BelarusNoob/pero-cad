import { createHash } from 'node:crypto';
import { readRecords } from './records.js';
import { readOrigins, type Origin } from './origins.js';
import { readSketches, type SketchLink } from './sketches.js';
import { partition } from './partition.js';
import { projectRecords } from './project.js';

type Graph=Awaited<ReturnType<typeof readRecords>>;
export type SnapshotData=ReturnType<typeof projectRecords> & {
  version:1;
  sources:{key:string; format:'b3d'|'skp'; links:Origin['sources']}[];
  sketches:SketchLink[];
};
export type SnapshotPaths={
  graph:Parameters<typeof readRecords>[0];
  origins:Parameters<typeof readOrigins>[0];
  sketches:Parameters<typeof readSketches>[0];
};

function check(valid:unknown):asserts valid {
  if(!valid)throw new Error('В источниках снимка расходятся связи моделей и карточек.');
}

export function prepareSnapshot(graph:Graph,origins:Origin[],links:SketchLink[],reserved:readonly string[]) {
  const records=new Map(graph.records.map(r=>[r.key,r]));
  check(records.size===origins.length && records.size===graph.records.length);
  const verified=origins.map(o=>{
    const record=records.get(o.key);
    check(record && record.model.key===o.key && o.sources.length>0);
    const model=record.model;
    check(('panels' in model)===(o.format==='b3d'));
    const cards=new Set('panels' in model ? record.nodes.map(n=>n.card):model.catalog.map(([id])=>id));
    check(cards.size===o.nodes.length && o.nodes.every(n=>cards.has(n.card)));
    if('panels' in model || !model.components.length)return o;
    // У компонентов SKP нет единого корневого узла. Для одинаковых ведомостей
    // компонентов и установок выбираем консервативное исключение всей записи.
    const extra=createHash('sha256').update(JSON.stringify([model.components,model.placements])).digest('hex');
    return {...o,rootGeometry:[...o.rootGeometry,'skp-'+extra]};
  });
  const {allowed,sketches,blocked,excludedCards}=partition(verified,links,reserved);
  const projection=projectRecords(graph,allowed.map(o=>o.key),excludedCards);
  const sources=allowed.map(({key,format,sources})=>{
    check(format!=='skb');
    return {key,format,links:structuredClone(sources)};
  });
  const data:SnapshotData={version:1,...projection,sources,sketches:structuredClone(sketches)};
  // Закрытый протокол испытания остаётся вне набора, доступного инструментам поиска.
  const audit={reserved:[...reserved],blocked:[...blocked].sort(),excludedCards:[...excludedCards].sort()};
  return {data,audit};
}

export async function buildSnapshot(files:SnapshotPaths,reserved:readonly string[]) {
  const [graph,origins,sketches]=await Promise.all([
    readRecords(files.graph),readOrigins(files.origins),readSketches(files.sketches),
  ]);
  return prepareSnapshot(graph,origins,sketches,reserved);
}
