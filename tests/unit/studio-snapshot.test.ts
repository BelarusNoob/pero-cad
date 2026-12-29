import { expect, it } from 'vitest';
import { prepareSnapshot } from '../../studio/library/snapshot.js';
import type { Origin } from '../../studio/library/origins.js';
import type { LibraryRecord } from '../../studio/library/records.js';

function sample(){
  const source=(key:string):Origin=>({key,format:'skp',
    sources:[{project:key,product:key,priority:'engineering'}],
    rootPatterns:[],rootGeometry:[],nodes:[{card:'part-'+key,patterns:[],geometry:[]}],
  });
  const origins=['s1','s2','s3'].map(source);
  const records:LibraryRecord[]=origins.map(({key},i)=>({
    key,nodes:[],assignments:[],
    model:{key,components:[[[100,200,i===2?400:250],12,6,8]],placements:[],catalog:[['part-'+key,0,[100,200,250]]]},
  }));
  const graph={dict:{family:['узел']},records,codebook:[]};
  const sketches=[{group:'reference',modelKeys:['s3'],images:[{ref:'three',hash:'photo'}],
    relation:'sameRecordOnly' as const,ambiguous:false}];
  return {origins,graph,sketches};
}

it('убирает копию SKP с заменённым идентификатором и не помещает контрольные ключи в снимок',()=>{
  const {graph,origins,sketches}=sample();
  const {data,audit}=prepareSnapshot(graph,origins,sketches,['s1']);
  expect(data.records.map(r=>r.key)).toEqual(['s3']);
  expect(data.sketches).toEqual(sketches);
  expect(JSON.stringify(data)).not.toMatch(/s1|s2/);
  expect(audit.blocked).toEqual(['s1','s2']);
  expect(graph.records).toHaveLength(3);
  expect(origins[0].rootGeometry).toEqual([]);
});

it('выдаёт пустой снимок, когда ни одного примера не осталось',()=>{
  const {graph,origins,sketches}=sample();
  const {data}=prepareSnapshot(graph,origins,sketches,['s1','s3']);
  expect(data.records).toEqual([]);
  expect(data.sketches).toEqual([]);
  expect(data.codebook).toEqual([]);
});

it('не присоединяет карточки или файлы другого источника',()=>{
  const {graph,origins,sketches}=sample();
  expect(()=>prepareSnapshot(graph,origins.slice(0,2),sketches,[])).toThrow();
  origins[0].nodes[0].card='part-s2';
  expect(()=>prepareSnapshot(graph,origins,sketches,[])).toThrow();
});
