import {listenForCalculations} from './relay.mjs';
import {exchange} from '../runtime/container.ts';
import {spawn} from 'node:child_process';
import {chmodSync, lstatSync, unlinkSync} from 'node:fs';

const path='/run/pero/kernel.sock';
const id=process.env.PERO_STUDIO_KERNEL_ID;
if(process.getuid()!==65532||!/^sha256:[a-f0-9]{64}$/.test(id))throw Error('Проверьте конфигурацию ВМ.');
const previous=lstatSync(path,{throwIfNoEntry:false});
if(previous){
  if(!previous.isSocket()||previous.uid!==65532)throw Error('Занятый путь вычислителя.');
  unlinkSync(path);
}
const app=listenForCalculations(path,id,async(input,signal)=>{
  const child=spawn('/bin/sh',['/vm/start.sh'],{env:{HOME:'/tmp',PATH:'/usr/bin:/bin'},cwd:'/vm'});
  return exchange(child,input,true,16*1024*1024,signal);
});
app.on('listening',()=>chmodSync(path,0o660));
