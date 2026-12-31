import type {Message} from '@earendil-works/pi-ai';
import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {adaptMounts,repeatMounts,type MountReceipt} from '../../studio/agent/repeat-mounts.js';
import {AdaptMountError} from '../../studio/agent/adapt-mounts.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import {runnerReceipts,visibleHardware,visibleJoints,visibleTrial} from '../../studio/server/runner-receipts.js';
import {section} from './studio-hardware-runners-fixture.js';
import {exporter,joints,pulls,runner,setup,turn} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);
type Card=Parameters<typeof section>[0];

async function resized(card:Card,width=640){
  const next=await section(card,exporter,width);
  return {...next,parentId:next.id,id:'resized'};
}

function log(records:MountReceipt[]):Message[]{
  return records.map(r=>({role:'toolResult',toolName:r.tool,toolCallId:r.id,isError:false,timestamp:2,
    content:[{type:'text',text:r.body}]}));
}

function measure(bytes:Buffer){
  const audit=auditBoring(bytes);
  expect(audit.coverage).toBe('checked');
  const signature=audit.holes.map(h=>JSON.stringify([h.sourceId,h.side,h.diameterMm,h.depthMm,h.drillMode])).sort();
  const pullsX=audit.holes.filter(h=>h.sourceId==='face').map(h=>Math.round(h.entry[0]*1e5)/1e5).sort((a,b)=>a-b);
  return {signature,pullsX};
}

test('изменение ширины переносит все установки и присадку, обновляет замеры и не ослабляет правку отделки',async()=>{
  const {snapshot,history,prior,library}=await setup();
  const next=await resized(library.runners!.templates[0]);
  const original=structuredClone(history);
  await expect(repeatMounts(snapshot,next,prior,history,library)).rejects.toThrow(/конструкц/i);
  const {file,receipts}=await adaptMounts(snapshot,next,prior,history,library);
  expect(history).toEqual(original);
  expect(file.revisionId).toBe(next.id);
  expect(file.sourceSha).toBe(next.artifact.hashes.b3d);
  expect(file.sha256).not.toBe(prior.sha256);
  const old=measure(prior.b3d),current=measure(file.b3d);
  expect(current.signature).toHaveLength(6);
  expect(current.signature).toEqual(old.signature);
  expect(old.pullsX).toEqual([196,340]);
  expect(current.pullsX).toEqual([266,410]);
  expect(receipts.map(r=>r.tool)).toEqual(['assess_runner','join_panels','mount_hardware']);
  const [a,b,c]=receipts.map(r=>new Set([r.id]));
  expect(new Set(receipts.map(r=>r.id)).size).toBe(3);
  const output=log(receipts);
  const checks=runnerReceipts(output,a,next);
  expect(checks[0].rows).toContainEqual({label:'Ширина короба',actualMm:628,requiredMm:628});
  if(!('hardware'in file))throw Error('Потеряны ручки');
  expect(visibleHardware(output,a,b,c,next,file,checks)).toMatchObject({
    axes:2,joints:{connections:1,owners:1,axes:2},runner:{article:runner.article,drawers:1},
  });
  const scene=importB3dWithNativeMeshes(file.b3d,'Сверка').scene;
  expect(scene.motions?.some(m=>m.tracks.some(t=>t.type==='slide'&&t.offset[2]===-261))).toBe(true);
  const edit=turn(next,library,[...history,...output],file);
  const changed=await edit.run('mount_hardware','change',{placements:[{key:'B',id:'two'}]});
  expect(changed.placements).toEqual([pulls[0],{...pulls[1],id:'two'}]);
  expect(measure(edit.file!.b3d).pullsX).toEqual(current.pullsX);
});

test('переносит только нужные слои без зависимости от числовых ID панелей в новой редакции',async()=>{
  const {snapshot,library}=await setup();
  const next=await resized(library.runners!.templates[0]);
  next.result.scene.panels.reverse();
  next.artifact=await deliverArtifact(next.result.scene,exporter);
  const tools=['assess_runner','join_panels','mount_hardware'] as const;
  const inputs=[runner,joints,{placements:pulls}];
  for(const mask of [1,2,4,3,5,6]){
    const source=turn(snapshot,library);
    const wanted=tools.filter((_,i)=>mask&(1<<i));
    for(const [i,tool] of tools.entries())if(wanted.includes(tool))await source.run(tool,tool,inputs[i]);
    const {file,receipts}=await adaptMounts(snapshot,next,source.file!,source.history,library);
    expect(receipts.map(r=>r.tool)).toEqual(wanted);
    const history=log(receipts);
    const [a,b,c]=tools.map(t=>new Set(receipts.filter(x=>x.tool===t).map(x=>x.id)));
    const checks=runnerReceipts(history,a,next);
    const visible='hardware'in file?visibleHardware(history,a,b,c,next,file,checks):
      'joints'in file?visibleJoints(history,a,b,next,file,checks):visibleTrial(history,a,next,file,checks);
    expect(visible?.sha256).toBe(file.sha256);
    expect(measure(file.b3d).signature).toEqual(measure(source.file!.b3d).signature);
  }
});

test('не возвращает частичную сборку при несовместимом зазоре или исчезнувшем фасаде и называет причину',async()=>{
  const {snapshot,history,prior,library}=await setup();
  const card=library.runners!.templates[0];
  const gap=await resized({...card,box:{...card.box,gapMm:8}});
  await expect(adaptMounts(snapshot,gap,prior,history,library)).rejects.toThrow(/зазор.*8.*6/i);
  const missing=await resized(card);
  missing.result.scene.panels=missing.result.scene.panels.filter(p=>p.id!=='face');
  missing.artifact=await deliverArtifact(missing.result.scene,exporter);
  await expect(adaptMounts(snapshot,missing,prior,history,library)).rejects.toThrow(/face/);
  const alone=turn(snapshot,library);
  await alone.run('mount_hardware','one',{placements:pulls});
  const thick=await resized({...card,facadeThicknessMm:20});
  await expect(adaptMounts(snapshot,thick,alone.file!,alone.history,library)).rejects.toThrow(/A.*20.*18/);
});

test('проверяет дополнительные суммы промежуточных слоёв и поддерживает ранние записи без этих полей',async()=>{
  const {snapshot,history,prior,library}=await setup();
  const next=await resized(library.runners!.templates[0]);
  const same={...snapshot,id:'same',parentId:snapshot.id};
  if(!prior.basis||!('joints'in prior.basis)||!prior.basis.runner)throw Error('Нет основания для проверки');
  delete prior.basis.runner.sha256;
  function edit(bad?:string){
    const changed=structuredClone(history);
    for(const entry of changed){
      if(entry.role!=='toolResult'||entry.content[0]?.type!=='text')throw Error('Нет квитанции');
      const payload=JSON.parse(entry.content[0].text);
      if(payload.trial)delete payload.trial.sha256;
      for(const field of ['runnerSha256','baseSha256']){
        if(field===bad&&field in payload)payload[field]='f'.repeat(64);
        else delete payload[field];
      }
      entry.content[0].text=JSON.stringify(payload);
    }
    return changed;
  }
  for(const field of ['runnerSha256','baseSha256']){
    await expect(adaptMounts(snapshot,next,prior,edit(field),library)).rejects.toBeInstanceOf(AdaptMountError);
    await expect(repeatMounts(snapshot,same,prior,edit(field),library)).rejects.toThrow();
  }
  const legacy=await adaptMounts(snapshot,next,prior,edit(),library);
  expect(measure(legacy.file.b3d).signature).toEqual(measure(prior.b3d).signature);
  expect((await repeatMounts(snapshot,same,prior,edit(),library)).file.b3d.equals(prior.b3d)).toBe(true);
});

test('проверяет выбранную исходную сборку до переноса и исключает чужую ветвь, подмену осей и потерю этапа',async()=>{
  const {snapshot,history,prior,library}=await setup();
  const next=await resized(library.runners!.templates[0]);
  const broken=structuredClone(history);
  const last=broken.at(-1)!;
  if(last.role!=='toolResult'||last.content[0]?.type!=='text')throw Error('Нет записи');
  const raw=JSON.parse(last.content[0].text);
  raw.placements[0].uMm+=5;
  last.content[0].text=JSON.stringify(raw);
  for(const invalid of [broken,history.slice(1),[...history,history[0]]])
    await expect(adaptMounts(snapshot,next,prior,invalid,library)).rejects.toThrow();
  await expect(adaptMounts(snapshot,{...next,parentId:'other'},prior,history,library)).rejects.toThrow();
  await expect(adaptMounts(snapshot,next,{...prior,sha256:'f'.repeat(64)},history,library)).rejects.toThrow();
  await expect(adaptMounts(snapshot,next,prior,history,{...library,joints:undefined})).rejects.toThrow();
  await expect(adaptMounts(snapshot,next,prior,history,library,AbortSignal.abort())).rejects.toThrow();
});
