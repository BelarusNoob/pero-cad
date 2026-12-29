import {request} from 'node:http';

/** Веб-процесс не имеет доступа к сокету. Клиент передаёт один пакет без аргументов запуска. */
export async function runViaSocket(path:string,image:string,input:Buffer,timeoutMs:number,maxBytes:number,signal?:AbortSignal):Promise<Buffer>{
  const timeout=AbortSignal.timeout(timeoutMs);
  const stop=signal?AbortSignal.any([signal,timeout]):timeout;
  stop.throwIfAborted();
  return new Promise<Buffer>((resolve,reject)=>{
    const fail=()=>reject(stop.aborted?stop.reason:Error('Отдельный вычислитель не подтвердил результат.'));
    const req=request({
      socketPath:path,path:'/calculate',agent:false,method:'POST',signal:stop,
      headers:{'content-type':'application/octet-stream','content-length':input.length,'x-pero-kernel':image},
    },res=>{
      const size=Number(res.headers['content-length']);
      if(res.statusCode!==200 || !Number.isSafeInteger(size) || size<=0 || size>maxBytes){
        res.destroy();fail();return;
      }
      const chunks:Buffer[]=[];
      res.on('data',(chunk:Buffer)=>chunks.push(chunk));
      res.once('error',fail);
      res.once('aborted',fail);
      res.once('end',()=>{if(res.complete)resolve(Buffer.concat(chunks));else fail();});
    });
    req.once('error',fail);
    req.end(input);
  });
}
