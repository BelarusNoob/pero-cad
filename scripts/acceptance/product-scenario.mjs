import assert from 'node:assert/strict';
import {basename} from 'node:path';
import {createHash} from 'node:crypto';
import {verifyScopedEdit} from './reference-evidence.mjs';

export function withinQuota(usage,limit=80){
  if(!usage||!Number.isInteger(limit)||limit<1||limit>95)return false;
  return ['rolling','weekly','monthly'].every(key=>Object.hasOwn(usage,key))&&
    Object.values(usage).every(item=>Number.isFinite(item?.percent)&&item.percent>=0&&item.percent<limit);
}

function message(text) {
  assert.ok(typeof text==='string' && text.trim(), 'There is no original user message');
  return text.replace(/\r\n/gu,'\n').trim();
}

// В запрос никогда не копируются разметка, идентификатор сценария и ожидаемая геометрия.
export function productSteps(fixture) {
  const steps=[{text:fixture.prompt,files:fixture.files,replies:fixture.replies},
    ...fixture.refinements??[], ...fixture.edits??[]];
  if(fixture.archivedTurns!==undefined){
    assert.ok(steps.every(s=>!s.replies?.length),'Archived turns cannot have injected answers');
    assert.deepEqual(steps.map(s=>createHash('sha256').update(message(s.text)).digest('hex')),fixture.archivedTurns);
  }
  return steps.map(step=>({
    instruction:message(step.text),
    files:(step.files??[]).map(({path,type,sha256})=>{
      assert.equal(path,basename(path));
      assert.match(path,/^[^\\/]+$/u);
      assert.match(sha256,/^[a-f0-9]{64}$/u);
      assert.ok(['image/jpeg','image/png','application/pdf'].includes(type));
      return {path,type,sha256};
    }),
    answers:(step.replies??[]).map(answer=>message(answer.text)),
  }));
}

// Одинаковая проверка после построения. Выбираем только открытую в редакторе деталь.
export function finishProbe(scene){
  const panel=scene.panels.find(p=>typeof p.id==='string'&&/^[a-zA-Z0-9_./:-]{1,256}$/u.test(p.id));
  if(!panel)return;
  const material=scene.materials.find(m=>m.id===panel.materialId);
  if(!material)return;
  const color=material.color?.toLowerCase()==='#536b62'?'#946c4f':'#536b62';
  const id='^'+panel.id.replaceAll('.','\\.')+'$';
  return {
    partId:panel.id,
    instruction:'Измени только цвет детали с идентификатором '+panel.id+' на '+color+'. Остальное сохрани.',
    allowed:[{id,fields:['materialId']}],
    expected:{rules:[{id,label:'Контрольная правка цвета',count:1,color}]},
  };
}

export function verifyFinishProbe(before,after){
  const probe=finishProbe(before);
  assert.ok(probe);
  const changes=verifyScopedEdit(before,after,probe.allowed);
  const materials=scene=>new Map(scene.materials.map(m=>[m.id,m]));
  const prior=materials(before),next=materials(after);
  assert.equal(prior.size,before.materials.length);
  assert.equal(next.size,after.materials.length);
  const retained=new Set();
  for(const p of [...before.panels,...before.solids??[]]){
    if(p.id!==probe.partId)retained.add(p.materialId);
    for(const edge of p.edges??[])retained.add(edge.materialId);
  }
  for(const id of retained){
    assert.ok(prior.has(id));
    assert.deepEqual(next.get(id),prior.get(id),'Изменён материал соседней детали или кромки.');
  }
  return changes;
}

export function verifyRequest(sent,body,instruction,profile) {
  assert.equal(sent.useExamples,false);
  assert.equal(sent.reuse,undefined);
  assert.ok(sent.instruction===instruction.trim(),'Unexpected changes to the task');
  assert.ok(!body.matches?.length);
  assert.equal(sent.profile.model,profile.model);
  assert.equal(sent.profile.effort,profile.effort);
  const calls=body.inferences??[body.inference];
  assert.ok(calls.length>0&&calls.every(call=>call?.modelId===profile.model));
}

export function proposalDecision(body){
  if(!body.pendingQuestion)return body;
  assert.equal(body.kind,'proposal');
  assert.equal(body.pendingQuestion.kind,'clarify');
  return body.pendingQuestion;
}

export function expectedAt(fixture,index){
  const stages=fixture.refinements??[];
  if(index===stages.length)return fixture.expected;
  if(index<stages.length)return index===0?fixture.initialExpected:stages[index-1].expected;
  return fixture.edits?.[index-stages.length-1]?.expected;
}

export function verifyDeployment(trial){
  assert.equal(trial.base,'https://cad-staging.peromebel.by');
  const {before,after,revision,startedAt,elapsedMs}=trial;
  assert.match(revision,/^[0-9a-f]{40}$/u);
  assert.match(before.digest,/^sha256:[0-9a-f]{64}$/u);
  assert.equal(before.digest,after.digest);
  assert.equal(before.revision,revision);
  assert.equal(after.revision,revision);
  assert.equal(before.startedAt,after.startedAt);
  assert.ok(Number.isSafeInteger(elapsedMs)&&elapsedMs>=0);
  assert.ok(Date.parse(before.startedAt)<=Date.parse(before.observed));
  assert.ok(Date.parse(before.observed)<=Date.parse(startedAt));
  assert.ok(Date.parse(after.observed)>=Date.parse(startedAt)+elapsedMs);
}

// Браузер не может подтвердить редактирование и повторное открытие в нативном БАЗИСе.
export function classifyTrial(row,stepCount,refinements=0) {
  if(!stepCount || row.artifacts.length!==stepCount||refinements>=stepCount)return 'incomplete';
  if(!row.originalPreserved||row.errors.length||row.artifacts.some((r,i)=>
    !r.readback || r.structural!==true && !(i<refinements&&r.structural==='intermediate')))return 'differences';
  if(row.artifacts.slice(refinements).some(r=>r.model?.modelStatus!=='checked'||r.visual?.verdict!=='match'))return 'review';
  if(stepCount===1||row.artifacts.slice(1).some(r=>!r.changes))return 'edit-required';
  return 'structural';
}
