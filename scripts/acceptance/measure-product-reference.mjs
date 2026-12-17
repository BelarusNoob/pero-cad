import { readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readReferenceSuite } from './browser/reference-suite.mjs';
import { compareProductReference } from './verify-reference-release.mjs';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.ts';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.ts';
import { verifyReferenceEvidence,verifyScopedEdit } from './reference-evidence.mjs';
import { productSteps,classifyTrial,expectedAt,verifyDeployment,finishProbe,verifyFinishProbe } from './product-scenario.mjs';

const [root,output,sha]=process.argv.slice(2);
assert.match(sha,/^[0-9a-f]{40}$/u);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const manifestHash=hash(await readFile(join(root,'manifest.json')));
const results=[];
for(const fixture of (await readReferenceSuite(root)).cases){
  const dir=join(output,fixture.key);
  const steps=productSteps(fixture), checks=[fixture,...fixture.refinements??[],...fixture.edits??[]];
  const result={key:fixture.key,outcome:'incomplete',native:'BLOCKED_EXTERNAL',errors:[],measurements:[]};
  results.push(result);
  try{
    const trial=JSON.parse(await readFile(join(dir,'trial.json'),'utf8'));
    assert.equal(trial.revision,sha);
    assert.equal(trial.key,fixture.key);
    assert.equal(trial.manifestHash,manifestHash);
    assert.equal(trial.promptHash,hash(fixture.prompt));
    assert.deepEqual(trial.inputs,fixture.files.map(f=>f.sha256));
    try{
      verifyDeployment(trial);
      result.deployment=trial.before.digest;
    }catch{result.errors.push('Нет подтверждения ревизии staging до и после опыта.');}
    result.elapsedMs=trial.elapsedMs;
    result.turns=trial.turns.length;
    result.outcome=trial.outcome;
    if(trial.finishProbe)assert.ok(steps.length===1&&!fixture.archivedTurns);
    if(fixture.archivedTurns){
      assert.deepEqual(trial.turns.map(t=>t.instructionHash),fixture.archivedTurns.slice(0,trial.turns.length));
      if(trial.turns.length!==fixture.archivedTurns.length)result.errors.push('Воспроизведены не все исходные реплики.');
    }
    let previous;
    let lastStep=-1;
    for(const [position,record] of trial.artifacts.entries()){
      const i=fixture.archivedTurns?trial.turns.map((t,index)=>t.kind==='proposal'?index:-1).filter(index=>index>=0)[position]:position;
      assert.ok(i>lastStep);
      lastStep=i;
      const tag=i?'edit-'+i:'first';
      assert.equal(record.tag,tag);
      const scene=JSON.parse(await readFile(join(dir,tag+'.json'),'utf8'));
      const glb=await readFile(join(dir,tag+'.glb'));
      const native=await readFile(join(dir,tag+'.b3d'));
      assert.equal(hash(glb),record.glb);assert.equal(hash(native),record.b3d);
      verifyB3dParts(native,scene);verifyGlbParts(glb,scene);
      const measurement={tag,readback:true,structural:false,ms:record.ms,
        checks:record.model?.modelStatus,visual:record.visual?.verdict};
      result.measurements.push(measurement);
      try{
        const probe=i===1&&trial.finishProbe?finishProbe(previous):undefined;
        if(probe)assert.equal(trial.turns.at(-1)?.instructionHash,hash(probe.instruction));
        const expected=probe?.expected??expectedAt(fixture,i);
        if(expected)verifyReferenceEvidence(scene,expected);
        else if(i>=(fixture.refinements?.length??0))result.errors.push('Нет независимых ожиданий для правки.');
        const allowed=probe?.allowed??checks[i]?.allowed;
        if(probe)verifyFinishProbe(previous,scene);
        else if(previous&&allowed)verifyScopedEdit(previous,scene,allowed);
        if(previous&&!allowed)result.errors.push('Нет подтверждения границ правки.');
        measurement.structural=expected?true:'intermediate';
      }catch(e){result.errors.push(e.message.slice(0,200));}
      if(i===(fixture.refinements?.length??0)&&fixture.files.length){
        const {pass,errors,capture}=await compareProductReference(root,fixture,{scene,glb,native});
        measurement.projections=Object.keys(capture);
        measurement.comparison=pass;
        result.errors.push(...errors);
        if(!pass&&!errors.length)result.errors.push('Нет подтверждения независимой сверки видов.');
      }
      previous=scene;
    }
    if(trial.outcome==='structural'){
      result.outcome=result.errors.length?'differences':classifyTrial(trial,steps.length+Number(!!trial.finishProbe),fixture.refinements?.length);
    }
  }catch(e){
    result.outcome='incomplete';
    result.errors.push(e.code==='ENOENT'?'Отсутствуют исходники или результат.':e.message.slice(0,220));
  }
  console.log(result.key,result.outcome,result.measurements.length,result.errors.length);
}
await writeFile(join(output,'measurements.json'),JSON.stringify({sha,manifestHash,results},null,2));
if(results.some(item=>item.outcome!=='structural'||item.native==='BLOCKED_EXTERNAL'))process.exitCode=2;
