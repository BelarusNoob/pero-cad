import type { ImageContent } from '@earendil-works/pi-ai';
import { loadSnapshot } from './files.js';
import { documents } from './search.js';
import type { Library } from './tools.js';
import { indexImages, indexVectors, type Embedding } from './vectors.js';

type Encoder<T>=(input:T,signal?:AbortSignal)=>Promise<Embedding>;
type Adapters={
  text?:{metadata:Parameters<typeof indexVectors>[1];bytes:Buffer;encode:Encoder<string>};
  vision?:{metadata:Parameters<typeof indexImages>[1];encode:Encoder<ImageContent>};
};

function rank<T>(encode:Encoder<T>,lookup:ReturnType<typeof indexVectors>) {
  return async (input:T,signal?:AbortSignal)=>{
    signal?.throwIfAborted();
    const embedding=await encode(input,signal);
    signal?.throwIfAborted();
    return lookup(embedding);
  };
}

/** Проверяем все переданные индексы до выдачи инструментов. Кодируем только сам запрос. */
export async function connectLibrary(root:string,id:string,{text,vision}:Adapters):Promise<Library> {
  const snapshot=await loadSnapshot(root,id);
  const library:Library={snapshot};
  if(text){
    const approved=new Set(documents(snapshot.data).map(doc=>doc.ref));
    const lookup=indexVectors(id,text.metadata,text.bytes,approved);
    library.semantic=rank(text.encode.bind(text),lookup);
  }
  if(vision){
    const lookup=indexImages(snapshot.data,vision.metadata);
    library.visual=rank(vision.encode.bind(vision),lookup);
  }
  return library;
}
