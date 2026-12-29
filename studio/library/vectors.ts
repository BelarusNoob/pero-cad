import { createHash } from 'node:crypto';
import type { SnapshotData } from './snapshot.js';

export type Embedding={model:string;embedding:number[]};
type Index={snapshot:string;model:string;dimension:number;positions:Record<string,number>;hash:string};
type Lookup=(query:Embedding)=>Map<string,number>;

function check(ok:unknown):asserts ok {
  if(!ok)throw new Error('Векторный индекс не соответствует снимку или содержит некорректные данные.');
}

function name(value:string){
  return typeof value==='string' && value.trim()!=='' && value===value.trim();
}

// Масштабирование до возведения в квадрат сохраняет направления очень коротких
// и длинных векторов, которые поставщик возвращает в JSON.
function normalized(values:number[]):Float64Array {
  check(Array.isArray(values) && values.length>0);
  let largest=0;
  for(const value of values){
    check(Number.isFinite(value));
    largest=Math.max(largest,Math.abs(value));
  }
  check(largest>0);
  const unit=new Float64Array(values.length);
  let sum=0;
  for(let i=0;i<unit.length;i++){
    const x=values[i]/largest;
    unit[i]=x;
    sum+=x*x;
  }
  const norm=Math.sqrt(sum);
  for(let i=0;i<unit.length;i++)unit[i]/=norm;
  return unit;
}

function request(query:Embedding,model:string,dimension:number){
  check(query?.model===model && (!dimension || query.embedding?.length===dimension));
  return normalized(query.embedding);
}

const cosine=(x:number)=>Math.max(-1,Math.min(1,x));

export function indexVectors(snapshotId:string,data:Index,bytes:Buffer,approved:ReadonlySet<string>):Lookup {
  const {model,dimension,positions}=data;
  check(name(snapshotId) && data.snapshot===snapshotId && name(model));
  check(Number.isSafeInteger(dimension) && dimension>0 && Buffer.isBuffer(bytes) && bytes.length%(4*dimension)===0);
  check(createHash('sha256').update(bytes).digest('hex')===data.hash);
  check(positions && typeof positions==='object' && !Array.isArray(positions));
  const refs=Object.entries(positions);
  const count=bytes.length/4/dimension;
  check(refs.length===approved.size && count<=refs.length);
  const used=new Set<number>();
  for(const [ref,row] of refs){
    check(approved.has(ref) && Number.isSafeInteger(row) && row>=0 && row<count);
    used.add(row);
  }
  check(used.size===count);

  // Копируем значения, чтобы подмена входного буфера после проверки не меняла результат.
  // Все значения float32 и их квадраты представимы в диапазоне Number.
  const matrix=new Float32Array(bytes.length/4);
  const inverse=new Float64Array(count);
  for(let row=0;row<count;row++){
    let sum=0;
    const end=(row+1)*dimension;
    for(let i=row*dimension;i<end;i++){
      const x=bytes.readFloatLE(i*4);
      matrix[i]=x;
      sum+=x*x;
    }
    check(Number.isFinite(sum) && sum>0);
    inverse[row]=1/Math.sqrt(sum);
  }
  return query=>{
    const unit=request(query,model,dimension);
    const scores=new Float64Array(count);
    // Одинаковые описания могут встречаться у разных изделий. Сравниваем строку один раз.
    for(let row=0;row<count;row++){
      const start=row*dimension;
      let dot=0;
      for(let i=0;i<dimension;i++)dot+=matrix[start+i]*unit[i];
      scores[row]=cosine(dot*inverse[row]);
    }
    const result=new Map<string,number>();
    for(const [ref,row] of refs)result.set(ref,scores[row]);
    return result;
  };
}

type ImageIndex={model:string;embeddings:Record<string,number[]>;hashes:Record<string,string>};
export function indexImages(snapshot:SnapshotData,vectors:ImageIndex):Lookup {
  const {model,embeddings,hashes}=vectors;
  check(name(model) && embeddings && typeof embeddings==='object' && !Array.isArray(embeddings));
  check(hashes && typeof hashes==='object' && !Array.isArray(hashes));
  const rows=new Map<string,Float64Array>();
  let dimension=0;
  for(const sketch of snapshot.sketches){
    for(const {ref,hash} of sketch.images){
      const key='I:'+ref;
      check(!rows.has(key) && Object.hasOwn(embeddings,ref));
      // Вложение может сохранить номер после замены самого изображения.
      check(Object.hasOwn(hashes,ref) && typeof hash==='string' && hash.length>0 && hashes[ref]===hash);
      const row=normalized(embeddings[ref]);
      if(!dimension)dimension=row.length;
      check(row.length===dimension);
      rows.set(key,row);
    }
  }
  check(rows.size===Object.keys(embeddings).length && rows.size===Object.keys(hashes).length);
  return query=>{
    const unit=request(query,model,dimension);
    const result=new Map<string,number>();
    for(const [key,row] of rows){
      let dot=0;
      for(let i=0;i<dimension;i++)dot+=row[i]*unit[i];
      result.set(key,cosine(dot));
    }
    return result;
  };
}
