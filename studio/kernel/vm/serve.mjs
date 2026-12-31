import {listenForCalculations} from './relay.mjs';
import {exchange} from '../runtime/container.ts';
import {createVmSlot} from '../runtime/prewarm.ts';
import {spawn} from 'node:child_process';
import {chmodSync, lstatSync, unlinkSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export function serveCalculations(path,id,start,signals){
  const app=listenForCalculations(path,id,(input,signal)=>slot.run(input,signal));
  const slot=createVmSlot(async(ready,signal)=>{
    const child=start();
    // exchange отправляет SIGKILL, но не ждёт выхода. Нужен именно close
    // после закрытия каналов. Событие error само по себе этого не гарантирует.
    const closed=new Promise(resolve=>child.once('close',resolve));
    try{
      return await exchange(child,ready,true,16*1024*1024,signal);
    }finally{
      await closed;
    }
  },480000);

  let stopping;
  function close(){
    if(stopping)return stopping;
    // Закрытие слушателя освобождает его Unix-сокет. Повторный unlink здесь
    // мог бы затронуть уже запущенный на том же пути экземпляр службы.
    const drained=new Promise(resolve=>app.close(resolve));
    app.closeAllConnections();
    stopping=Promise.all([drained,slot.close()]).then(([error])=>{
      if(error&&error.code!=='ERR_SERVER_NOT_RUNNING')throw error;
    }).finally(()=>{
      signals.off('SIGTERM',stop);
      signals.off('SIGINT',stop);
    });
    return stopping;
  }
  function stop(){
    close().catch(()=>{process.exitCode=1;});
  }
  signals.on('SIGTERM',stop);
  signals.on('SIGINT',stop);
  app.once('error',()=>{process.exitCode=1;stop();});
  return {app,close};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const path='/run/pero/kernel.sock';
  const id=process.env.PERO_STUDIO_KERNEL_ID;
  if(process.getuid()!==65532||!/^sha256:[a-f0-9]{64}$/.test(id))throw Error('Проверьте конфигурацию ВМ.');
  const previous=lstatSync(path,{throwIfNoEntry:false});
  if(previous){
    if(!previous.isSocket()||previous.uid!==65532)throw Error('Занятый путь вычислителя.');
    unlinkSync(path);
  }
  const start=()=>spawn('/bin/sh',['/vm/start.sh'],{env:{HOME:'/tmp',PATH:'/usr/bin:/bin'},cwd:'/vm'});
  const {app}=serveCalculations(path,id,start,process);
  app.on('listening',()=>chmodSync(path,0o660));
}
