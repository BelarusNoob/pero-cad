import {rmSync,writeFileSync} from 'node:fs';
import {config,loadEnv} from '../../apps/api/src/config.js';
import {startStaging} from './startup.js';

const marker='/tmp/pero-studio-ready';
const controller=new AbortController();
const stop=()=>controller.abort();
process.once('SIGINT',stop);
process.once('SIGTERM',stop);
try{
  rmSync(marker,{force:true});
  const env=loadEnv();
  if(!env.POSTGRES_HOST || !env.POSTGRES_USER || !env.POSTGRES_DB || !env.POSTGRES_PASSWORD)
    throw Error('Проверьте настройки базы.');
  await startStaging(env,config().postgres,controller.signal,()=>{
    try{
      writeFileSync(marker,'ready\n',{flag:'wx',mode:0o600});
      console.log('Исполнитель студии готов.');
    }catch{stop();process.exitCode=1;console.error('Не удалось подтвердить готовность исполнителя.');}
  });
}catch{
  if(!controller.signal.aborted){
    console.error('Не удалось запустить исполнитель студии. Проверьте конфигурацию и доступность зависимостей.');
    process.exitCode=1;
  }
}finally{
  stop();
  try{rmSync(marker,{force:true});}catch{process.exitCode=1;}
}
