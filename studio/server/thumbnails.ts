import sharp from 'sharp';
import { renderView } from '../agent/render.js';

export class Thumbnails {
  private readonly cache=new Map<string,Buffer>();
  private readonly pending=new Map<string,Promise<Buffer|undefined>>();
  private queue=Promise.resolve();

  get(key:string,load:()=>Promise<Buffer|undefined>):Promise<Buffer|undefined>{
    const cached=this.cache.get(key);
    if(cached){
      this.cache.delete(key);
      this.cache.set(key,cached);
      return Promise.resolve(cached);
    }
    const current=this.pending.get(key);
    if(current)return current;

    // В очереди остаются только функции чтения. Распакованную сборку держим в памяти по одной.
    const task=this.queue.then(async()=>{
      const glb=await load();
      if(!glb)return;
      const image=await renderView(glb,'corner');
      const bytes=await sharp(image).resize({width:192,height:150,fit:'contain',background:'#f4f3ef'})
        .webp({quality:82}).toBuffer();
      if(this.cache.size===96)this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key,bytes);
      return bytes;
    });
    this.pending.set(key,task);
    // Ошибку получают все запросы этой редакции. Следующая редакция не зависит от её результата.
    const finish=()=>{this.pending.delete(key);};
    this.queue=task.then(finish,finish);
    return task;
  }
}
