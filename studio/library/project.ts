import type { LibraryRecord, MaterialCode, readRecords } from './records.js';

type Graph=Awaited<ReturnType<typeof readRecords>>;
export type ProjectedRecord=LibraryRecord & {indexable:number[]};

/** Новая нумерация не зависит от того, какие изделия и декоры были изъяты до индексации. */
export function projectRecords(graph:Graph,keys:readonly string[],excludedCards:ReadonlySet<string>) {
  const sources=new Map(graph.records.map(r=>[r.key,r]));
  if(sources.size!==graph.records.length || new Set(keys).size!==keys.length)
    throw new Error('В источнике или выборке повторяется ключ модели.');

  const codebook:MaterialCode[]=[];
  const materials=new Map<number,number>();
  function code(old:number) {
    const known=materials.get(old);
    if(known!==undefined)return known;
    const value=graph.codebook[old];
    if(!value)throw new Error('Не найдена отделка детали.');
    const next=codebook.length;
    materials.set(old,next);
    codebook.push(structuredClone(value));
    return next;
  }

  let nextNode=0;
  const records=keys.map((key,row):ProjectedRecord=>{
    const source=sources.get(key);
    if(!source)throw new Error('Не найден ключ модели в исходной базе.');
    const record=structuredClone(source);
    const {model,nodes,assignments}=record;
    const indexable:number[]=[];
    if('groups' in model){
      const ids=new Map<number,number>();
      for(const [i,group] of model.groups.entries()){
        const node=nodes[i];
        node.row=row;
        ids.set(group.at,nextNode);
        group.at=nextNode++;
        // Одинаковый узел остаётся в сборке. Его нельзя отдельно выдавать для переноса.
        // Внешние панели служат соседними опорами и сами по себе не образуют узел.
        if(!excludedCards.has(node.card) && (group.internal>0 || group.f.length>0))indexable.push(i);
      }
      for(const a of assignments){
        a[0]=row;
        a[2]=code(a[2]);
        for(const edge of a[9])edge[0]=code(edge[0]);
        a[10]=a[10].map(old=>{
          const at=ids.get(old);
          if(at===undefined)throw new Error('Не найден узел детали в выбранной модели.');
          return at;
        });
        for(const layer of a[11])layer[0]=code(layer[0]);
      }
    }
    return {...record,indexable};
  });
  return {dict:structuredClone(graph.dict),records,codebook};
}
