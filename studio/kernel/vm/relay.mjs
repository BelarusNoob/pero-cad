import {createServer} from 'node:http';

const maximum=4*1024*1024;
export function listenForCalculations(path,id,run){
  let busy=false;
  const server=createServer({requestTimeout:12000,headersTimeout:8000},async(req,res)=>{
    const stop=code=>{res.writeHead(code,{connection:'close'});res.end();};
    const size=Number(req.headers['content-length']);
    if(req.url!=='/calculate'||req.method!=='POST'||req.headers['x-pero-kernel']!==id||
       !Number.isSafeInteger(size)||size<=1||size>maximum)return stop(400);
    if(busy)return stop(503);
    busy=true;
    const cancel=new AbortController();
    res.once('close',()=>{if(!res.writableFinished)cancel.abort();});
    try{
      const data=[];
      for await(const part of req)data.push(part);
      const packet=Buffer.concat(data);
      if(packet.length!==size||packet.indexOf(10)!==packet.length-1||packet.includes(13))return stop(400);
      const signal=AbortSignal.any([cancel.signal,AbortSignal.timeout(480000)]);
      signal.throwIfAborted();
      const result=await run(packet,signal);
      signal.throwIfAborted();
      if(!result.length||result.length>16*1024*1024)return stop(502);
      res.writeHead(200,{'content-length':result.length,'content-type':'application/octet-stream',connection:'close'});
      res.end(result);
    }catch{if(!res.destroyed)stop(502);}
    finally{busy=false;}
  });
  return server.listen(path);
}
