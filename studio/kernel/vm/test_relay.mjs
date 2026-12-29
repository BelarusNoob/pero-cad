import assert from 'node:assert/strict';
import {test} from 'node:test';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {listenForCalculations} from './relay.mjs';
import {runViaSocket} from '../runtime/socket.ts';

const id='sha256:'+'1'.repeat(64);
const packet=Buffer.from('{"version":1,"source":"example","params":{}}\n');
const reply=Buffer.from('{"parts":[]}');
async function server(t,fn){
  const uuid=randomUUID();
  const path=process.platform==='win32'?'\\\\.\\pipe\\'+uuid:join(tmpdir(),uuid+'.sock');
  const app=listenForCalculations(path,id,fn);
  t.after(()=>{app.closeAllConnections();app.close();});
  await once(app,'listening');
  return (input=packet,signal,tag=id)=>runViaSocket(path,tag,input,6000,1000,signal);
}
test('применяет закреплённую версию и передаёт программе только один пакет',async t=>{
  let count=0;
  const call=await server(t,async bytes=>{count++;assert.deepEqual(bytes,packet);return reply;});
  await assert.rejects(call(packet,undefined,'sha256:'+'2'.repeat(64)));
  await assert.rejects(call(Buffer.concat([packet,packet])));
  assert.deepEqual(await call(),reply);
  assert.equal(count,1);
});
test('отмена клиента останавливает расчёт, одновременный запуск не попадает в ту же ВМ',async t=>{
  const started=Promise.withResolvers(), stopped=Promise.withResolvers();
  let attempts=0;
  const call=await server(t,async(_bytes,signal)=>{
    attempts++;started.resolve();
    await once(signal,'abort');
    stopped.resolve();
    throw Error('cancelled');
  });
  const control=new AbortController();
  const request=call(packet,control.signal);
  await started.promise;
  await assert.rejects(call());
  control.abort();
  await assert.rejects(request);
  await stopped.promise;
  assert.equal(attempts,1);
});
test('не возвращает клиенту диагностику среды и не принимает слишком большой результат',async t=>{
  let attempts=0;
  const call=await server(t,async()=>{
    if(!attempts++)throw Error('диагностика процесса');
    return Buffer.alloc(1024);
  });
  await assert.rejects(call(),error=>!error.message.includes('диагностика процесса'));
  await assert.rejects(call());
});
