import {createHash} from 'node:crypto';
import type {Message} from '@earendil-works/pi-ai';
import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {exporter,joints,pulls,runner,setup,turn} from './studio-mount-fixture.js';
import type {Snapshot} from '../../studio/agent/workspace.js';
import {repeatMounts,type MountReceipt} from '../../studio/agent/repeat-mounts.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {runnerReceipts,visibleTrial,visibleJoints,visibleHardware} from '../../studio/server/runner-receipts.js';

const test=it.skipIf(!hasB3dExporter);
async function finish(before:Snapshot):Promise<Snapshot>{
  const scene=structuredClone(before.result.scene);
  scene.materials.push({id:'paint',name:'Эмаль',color:'#386549'});
  scene.panels.find(p=>p.id==='face')!.materialId='paint';
  return {...before,id:'next',parentId:before.id,result:{...before.result,scene},artifact:await deliverArtifact(scene,exporter)};
}

function log(records:MountReceipt[]):Message[]{
  return records.map(r=>({role:'toolResult',toolName:r.tool,toolCallId:r.id,isError:false,timestamp:2,
    content:[{type:'text',text:r.body}]}));
}

test('повторяет все слои, выдаёт свежие квитанции для API, повторной отделки и точечной правки',async()=>{
  const {snapshot,history,prior,library}=await setup();
  const next=await finish(snapshot);
  const old=structuredClone(history);
  const {file,receipts}=await repeatMounts(snapshot,next,prior,history,library);
  expect(history).toEqual(old);
  expect(file.revisionId).toBe(next.id);
  expect(file.sourceSha).toBe(next.artifact.hashes.b3d);
  expect(file.sha256).not.toBe(prior.sha256);
  expect(auditBoring(file.b3d).holes).toEqual(auditBoring(prior.b3d).holes);
  expect(receipts.map(r=>r.tool)).toEqual(['assess_runner','join_panels','mount_hardware']);
  expect(new Set(receipts.map(r=>r.id)).size).toBe(3);
  for(const entry of receipts){
    expect(entry.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    expect(entry.body).not.toMatch(/"(b3d|panelSummary|findings|review|access|notes)"|пример/i);
    expect(JSON.parse(entry.body).releaseAllowed).toBe(false);
  }
  const audit=log(receipts);
  const calls=receipts.map(r=>new Set([r.id]));
  const checks=runnerReceipts(audit,calls[0],next);
  expect(checks).toHaveLength(1);
  if(!('hardware' in file))throw Error('Потеряны ручки');
  expect(visibleHardware(audit,calls[0],calls[1],calls[2],next,file,checks)).toMatchObject({
    axes:2,joints:{connections:1,owners:1,axes:2},runner:{article:runner.article,drawers:1},
  });
  const edit=turn(next,library,[...history,...audit],file);
  const changed=await edit.run('mount_hardware','change',{placements:[{key:'A',id:'two'}]});
  expect(changed.placements).toEqual([{...pulls[0],id:'two'},pulls[1]]);
  expect(auditBoring(edit.file!.b3d).matched).toBe(6);
  const again=await repeatMounts(next,{...snapshot,parentId:next.id},file,audit,library);
  expect(again.file.b3d.equals(prior.b3d)).toBe(true);
  expect(new Set([...receipts,...again.receipts].map(r=>r.id)).size).toBe(6);
});

test('пропускает отсутствующие слои и формирует видимые результаты каждого сочетания',async()=>{
  const {snapshot,library}=await setup();
  const next=await finish(snapshot);
  const tools=['assess_runner','join_panels','mount_hardware'] as const;
  const inputs=[runner,joints,{placements:pulls}];
  for(const mask of [1,2,4,3,5,6]){
    const source=turn(snapshot,library);
    const wanted=tools.filter((_,i)=>mask&(1<<i));
    for(const [i,tool] of tools.entries())if(wanted.includes(tool))await source.run(tool,tool,inputs[i]);
    const {file,receipts}=await repeatMounts(snapshot,next,source.file!,source.history,library);
    expect(receipts.map(r=>r.tool)).toEqual(wanted);
    const history=log(receipts);
    const [a,b,c]=tools.map(t=>new Set(receipts.filter(x=>x.tool===t).map(x=>x.id)));
    const checks=runnerReceipts(history,a,next);
    const visible='hardware'in file?visibleHardware(history,a,b,c,next,file,checks):
      'joints'in file?visibleJoints(history,a,b,next,file,checks):visibleTrial(history,a,next,file,checks);
    expect(visible?.sha256).toBe(file.sha256);
    expect(auditBoring(file.b3d).holes).toEqual(auditBoring(source.file!.b3d).holes);
  }
});

test('отказывает атомарно при чужой редакции, иной геометрии, повреждении квитанции или подмене байтов',async()=>{
  const {snapshot,history,prior,library}=await setup();
  const next=await finish(snapshot);
  const abort=AbortSignal.abort();
  await expect(repeatMounts(snapshot,next,prior,history,library,abort)).rejects.toThrow();
  for(const invalid of [{...prior,revisionId:'foreign'},{...prior,sha256:'f'.repeat(64)},
    {...prior,b3d:snapshot.artifact.b3d},{...prior,basis:{...prior.basis!,sourceSha:'a'.repeat(64)}}])
    await expect(repeatMounts(snapshot,next,invalid,history,library)).rejects.toThrow();
  const damaged=structuredClone(history);
  const last=damaged.at(-1)!;
  if(last.role!=='toolResult'||last.content[0]?.type!=='text')throw Error('Нет записи');
  const data=JSON.parse(last.content[0].text);
  data.placements[0].uMm+=4;
  last.content[0].text=JSON.stringify(data);
  for(const bad of [history.slice(1),[...history,history[0]],damaged])
    await expect(repeatMounts(snapshot,next,prior,bad,library)).rejects.toThrow();
  const other=Buffer.from('повреждено');
  const swapped={...next,artifact:{...next.artifact,b3d:other,hashes:{...next.artifact.hashes,
    b3d:createHash('sha256').update(other).digest('hex')}}};
  await expect(repeatMounts(snapshot,swapped,prior,history,library)).rejects.toThrow();
  await expect(repeatMounts(snapshot,next,prior,history,{...library,hardware:undefined})).rejects.toThrow();
  next.result.scene.panels[0].max[1]+=1;
  await expect(repeatMounts(snapshot,next,prior,history,library)).rejects.toThrow();
});
