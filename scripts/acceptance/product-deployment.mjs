import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import assert from 'node:assert/strict';

const options=['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','UpdateHostKeys=no',
  '-o','ForwardAgent=no','-o','ConnectTimeout=6','pve-nb'];
const probe=async(...args)=>(await promisify(execFile)('ssh',[...options,...args],
  {windowsHide:true,timeout:20000,maxBuffer:16384})).stdout.trim();

// Чтение только с CT116. Не возвращать окружение контейнера, токены или журнал целиком.
export async function inspectDeployment(revision){
  const read=(...args)=>probe('pct','exec','116','--',...args);
  assert.match(await probe('hostname'),/^(pve|pve-nb)$/u);
  assert.equal(await read('hostname'),'pero-cad-staging');
  const state=JSON.parse(await read('cat','/opt/pero-cad-staging/state/watch.json'));
  assert.ok(!state.pending && state.last.status==='deployed');
  assert.equal(state.current.revision,revision);
  const fields=await read('docker','inspect','--format',
    "'{{.State.Running}} {{.State.StartedAt}} {{.Config.Image}} {{.Image}} {{index .Config.Labels \"org.opencontainers.image.revision\"}}'",
    'pero-cad-staging-web-1');
  const [running,startedAt,reference,imageId,actual]=fields.split(' ');
  assert.equal(running,'true');
  assert.equal(actual,revision);
  assert.match(reference,/^ghcr\.io\/belarusnoob\/pero-cad-staging-web@sha256:[0-9a-f]{64}$/u);
  assert.equal(state.current.web,reference);
  const digest=reference.split('@')[1];
  const resolved=await read('docker','image','inspect','--format',"'{{.Id}} {{json .RepoDigests}}'",reference);
  assert.equal(resolved.split(' ')[0],imageId);
  assert.ok(JSON.parse(resolved.slice(imageId.length+1)).includes(reference));
  return {revision,digest,startedAt,observed:new Date().toISOString()};
}
