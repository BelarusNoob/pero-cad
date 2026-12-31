import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {existsSync,readFileSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {runViaSocket} from '../../studio/kernel/runtime/socket.ts';
import {serveCalculations} from '../../studio/kernel/vm/serve.mjs';

const id='sha256:'+'1'.repeat(64);
const packet=Buffer.from('{"version":1,"params":{}}\n');
const response=Buffer.from('{"ok":true}');
const vm=()=>{
  const child=Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),
    killed:Promise.withResolvers(),received:Promise.withResolvers(),writes:[],kills:[],closed:false,
    kill(signal){this.kills.push(signal);this.killed.resolve(signal);return true;},
    exit(){if(this.closed)return;this.closed=true;this.emit('close',null,'SIGKILL');},
    warm(){this.stdout.write('Linux\r\nPERO_READY\r\n');},
  });
  child.stdin.on('data',data=>{child.writes.push(data);child.received.resolve(data);});
  return child;
};

async function stand(t){
  const uuid=randomUUID();
  const path=process.platform==='win32'?'\\\\.\\pipe\\'+uuid:join(tmpdir(),uuid+'.sock');
  const machines=[];
  const signals=new EventEmitter();
  const {app,close}=serveCalculations(path,id,()=>{
    const child=vm();
    machines.push(child);
    signals.emit('spawn',child);
    return child;
  },signals);
  t.after(async()=>{
    const stopped=close();
    for(const child of machines)child.exit();
    await stopped;
  });
  await once(app,'listening');
  const call=signal=>runViaSocket(path,id,packet,4000,1024,signal);
  const probe=()=>new Promise((resolve,reject)=>{
    const req=request({socketPath:path,path:'/health',method:'GET',agent:false},res=>{
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error',reject);
    req.end();
  });
  return {app,signals,close,machines,call,probe,path};
}

test('сокет принимает подключения при подготовке, а следующая ВМ и ответ ждут close QEMU', {timeout:6000},async t=>{
  const {machines,call,probe}=await stand(t);
  assert.equal(machines.length,1);
  assert.equal(await probe(),400);
  const first=machines[0];
  assert.deepEqual(first.writes,[]);
  first.warm();
  assert.deepEqual(first.writes,[]);
  let returned=false;
  const reply=call().then(value=>{returned=true;return value;});
  assert.deepEqual(await first.received.promise,packet);
  first.stdout.write('PERO_RESULT {"ok":true}\nPERO_OK\n');
  assert.equal(await first.killed.promise,'SIGKILL');
  await tick();
  assert.equal(returned,false);
  assert.equal(machines.length,1);
  await assert.rejects(call());
  first.exit();
  assert.deepEqual(await reply,response);
  assert.equal(machines.length,2);
  assert.deepEqual(first.writes,[packet]);
  assert.deepEqual(machines[1].writes,[]);
});

test('отмена клиента останавливает только назначенный процесс и ждёт его закрытия', {timeout:6000},async t=>{
  const {machines,call}=await stand(t);
  const client=new AbortController();
  const first=machines[0];
  first.warm();
  const rejected=assert.rejects(call(client.signal));
  await first.received.promise;
  client.abort();
  await rejected;
  assert.equal(await first.killed.promise,'SIGKILL');
  assert.equal(machines.length,1);
  first.exit();
  await tick();
  assert.equal(machines.length,2);
  assert.deepEqual(machines[1].kills,[]);
  assert.deepEqual(machines[1].writes,[]);
});

for(const signal of ['SIGTERM','SIGINT']){
  test(signal+' прекращает приём и дожидается ВМ, не поднимая новую', {timeout:6000},async t=>{
    const {app,machines,signals,close,probe,path,call}=await stand(t);
    const child=machines[0];
    let failed;
    if(signal==='SIGINT'){
      child.warm();
      failed=assert.rejects(call());
      await child.received.promise;
    }
    signals.emit(signal);
    assert.equal(app.listening,false);
    assert.deepEqual(child.kills,['SIGKILL']);
    signals.emit(signal);
    let stopped=false;
    const shutdown=close().then(()=>{stopped=true;});
    await tick();
    assert.equal(stopped,false);
    await assert.rejects(probe());
    child.exit();
    await shutdown;
    await failed;
    assert.equal(machines.length,1);
    assert.deepEqual(child.kills,['SIGKILL']);
    assert.equal(signals.listenerCount('SIGTERM'),0);
    assert.equal(signals.listenerCount('SIGINT'),0);
    if(process.platform!=='win32')assert.equal(existsSync(path),false);
  });
}

test('ошибка канала до READY не запускает бесконечный прогрев и не подменяет close', {timeout:6000},async t=>{
  const {machines,call,signals}=await stand(t);
  const first=machines[0];
  first.emit('error',Error('прерван запуск'));
  await first.killed.promise;
  await tick();
  assert.equal(machines.length,1);
  first.exit();
  await tick();
  assert.equal(machines.length,1);
  const started=once(signals,'spawn');
  const job=call();
  await started;
  const next=machines[1];
  next.warm();
  await next.received.promise;
  next.stdout.write('PERO_RESULT {"ok":true}\nPERO_OK\n');
  await next.killed.promise;
  next.exit();
  assert.deepEqual(await job,response);
});

test('в образ вычислителя попадают оба модуля runtime',()=>{
  const file=readFileSync(new URL('../../studio/kernel/vm/Dockerfile.relay',import.meta.url),'utf8');
  const ignore=readFileSync(new URL('../../studio/kernel/vm/Dockerfile.relay.dockerignore',import.meta.url),'utf8');
  for(const name of ['container.ts','prewarm.ts']){
    assert(file.split(/\r?\n/).some(line=>line.startsWith('COPY ')&&line.includes('runtime/'+name)&&line.includes('/runtime/')));
    assert(ignore.split(/\r?\n/).includes('!runtime/'+name));
  }
});

test('родитель получает close реального процесса перед новым запуском', {timeout:8000},async t=>{
  const uuid=randomUUID();
  const path=process.platform==='win32'?'\\\\.\\pipe\\'+uuid:join(tmpdir(),uuid+'.sock');
  const signals=new EventEmitter();
  const children=[];
  let live=0,maximum=0;
  // Тестовый процесс поддерживает тот же обмен и остаётся жить до SIGKILL.
  const worker=String.raw`
    process.stdout.write('PERO_READY\n');
    process.stdin.once('data',()=>process.stdout.write('PERO_RESULT {"ok":true}\nPERO_OK\n'));
    setInterval(()=>{},1000);
  `;
  const {app,close}=serveCalculations(path,id,()=>{
    const child=spawn(process.execPath,['-e',worker],{windowsHide:true});
    children.push(child);
    maximum=Math.max(maximum,++live);
    child.once('close',()=>{live--;});
    return child;
  },signals);
  t.after(close);
  await once(app,'listening');
  const reply=await runViaSocket(path,id,packet,4000,1024);
  assert.deepEqual(reply,response);
  assert.equal(children.length,2);
  assert.equal(maximum,1);
  signals.emit('SIGTERM');
  await close();
  assert.equal(live,0);
  assert(children.every(c=>c.killed));
});
