import {chromium} from 'playwright';
import {readReferenceSuite} from './reference-suite.mjs';
import {verifyReferenceEvidence,verifyScopedEdit} from '../reference-evidence.mjs';
import {verifyGlbParts} from '../../../packages/web-model/src/verify-glb.ts';
import {verifyB3dParts} from '../../../packages/web-model/src/verify-b3d.ts';
import assert from 'node:assert/strict';
import {join,resolve,relative,isAbsolute} from 'node:path'; import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {inspectDeployment} from '../product-deployment.mjs';
import { productSteps, classifyTrial, verifyRequest,expectedAt,verifyDeployment,withinQuota,proposalDecision,finishProbe,verifyFinishProbe } from '../product-scenario.mjs';
import {fileURLToPath} from 'node:url';
const [base,input,output,revision,subset,model='deepseek-v4.1-flash',effort='low']=process.argv.slice(2);
const url=new URL(base);
assert.ok(url.origin===base && (base==='https://cad-staging.peromebel.by' ||
  url.protocol==='http:'&&['127.0.0.1','localhost'].includes(url.hostname)));
assert.match(revision,/^[0-9a-f]{40}$/u);
const root=resolve(input),dir=resolve(output);
const repo=fileURLToPath(new URL('../../../',import.meta.url));
for(const path of [root,dir]){
  const rel=relative(repo,path);
  assert.ok(isAbsolute(rel)||/^\.\.[\\/]/u.test(rel),'Keep private fixtures and evidence outside the checkout');
}
assert.ok(process.env.PERO_ACCEPTANCE_INVITE?.trim()&&process.env.OPENCODE_GO_API_KEY);
const suite=await readReferenceSuite(root);
const hash=x=>createHash('sha256').update(x).digest('hex');
const manifestHash=hash(await readFile(join(root,'manifest.json')));
const keys=subset&&subset!=='all'?subset.split(','):suite.cases.map(c=>c.key);
assert.equal(keys.length,new Set(keys).size);
for(const key of keys) productSteps(suite.cases.find(c=>c.key===key));
await mkdir(dir,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.PERO_ACCEPTANCE_CHROME,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
const ctx=await browser.newContext({viewport:{width:1440,height:940}});
ctx.setDefaultTimeout(45000);
const quota=async()=>{
  const r=await fetch('https://opencode.ai/inference/go/v1/usage',{
    headers:{authorization:'Bearer '+process.env.OPENCODE_GO_API_KEY},redirect:'error'});
  const limit=Number(process.env.PERO_ACCEPTANCE_QUOTA_LIMIT??80);
  if(!r.ok||!withinQuota((await r.json()).usage,limit))throw Error('QUOTA');
};
try{
 const login=await ctx.request.post(base+'/api/web/session',{data:{token:process.env.PERO_ACCEPTANCE_INVITE.trim()},maxRedirects:0});
 assert.equal(login.status(),200);
 for(const key of keys){
  const c=suite.cases.find(x=>x.key===key);assert.ok(c);
  const steps=productSteps(c);
  const staging=base==='https://cad-staging.peromebel.by';
  const before=staging?await inspectDeployment(revision):undefined;
  const target=join(dir,c.key);
  await mkdir(target); // Старые отчёты не перезаписываем даже при прерванном запуске.
  const page=await ctx.newPage();const btn=name=>page.getByRole('button',{name,exact:true});
  const row={key:c.key,base,before,revision,manifestHash,model,effort,manualCorrections:0,manualCorrectionMs:0,startedAt:new Date().toISOString(),promptHash:hash(c.prompt),inputs:c.files.map(f=>f.sha256),turns:[],artifacts:[],outcome:'open',native:'BLOCKED_EXTERNAL',errors:[]};
  const save=()=>writeFile(join(target,'trial.json'),JSON.stringify(row,null,2));
  page.on('pageerror',e=>row.errors.push(e.name));
  let phase='open';const elapsed=Date.now();
  try{
   await page.goto(base);
   row.assets=await page.locator('script[src]').evaluateAll(tags=>tags.map(t=>new URL(t.src).pathname));
   await btn('Создать проект').click();await btn('Открыть чат конструктора').click();
   await page.getByLabel('Модель',{exact:true}).selectOption(model); await page.getByLabel('Глубина рассуждения').selectOption(effort);
   const id=new URL(page.url()).searchParams.get('planner');assert.ok(id&&id!=='list');row.project=id;
   const project=base+'/api/web/cad/planner/projects/'+encodeURIComponent(id);
   async function attach(files) {
    if(!files.length)return;
    const upload=await Promise.all(files.map(async f=>{
      const buffer=await readFile(join(root,f.path));assert.equal(hash(buffer),f.sha256);
      return {name:'source-'+f.sha256.slice(0,8)+(f.type==='image/png'?'.png':f.type==='application/pdf'?'.pdf':'.jpg'),mimeType:f.type,buffer};
    }));
    await page.getByLabel('Фото и чертежи изделия',{exact:true}).setInputFiles(upload);
    await page.locator('.product-source').nth(files.length-1).waitFor({timeout:180000});
   }
   await save();
   const text=page.getByLabel('Команда для ИИ',{exact:true});
   const start=Date.now();
   async function ask(instruction){
    await quota();
    phase='request';
    const examples=page.getByRole('checkbox',{name:'Искать аналоги в базе PERO'});
    if(await examples.isChecked())await examples.uncheck();
    await text.fill(instruction);
    const endpoint=project+'/command-proposal';
    const pending=page.waitForRequest(r=>r.url()===endpoint&&r.method()==='POST',{timeout:15000});
    const t=Date.now();
    const [request]=await Promise.all([pending,btn('Отправить задание').click()]);
    console.log(c.key, 'request sent');
    const res=await request.response();
    assert.ok(res,'Command interrupted');
    const body=await res.json(),sent=request.postDataJSON();
    const decision=proposalDecision(body);
    row.turns.push({instructionHash:hash(instruction),durationMs:Date.now()-t,status:res.status(),kind:decision.kind,error:body.error,
       inferences:body.inferences??[body.inference],questions:decision.questions,message:decision.message,
       ...(body.pendingQuestion&&{preview:body.id})});
    await save();
    if(!res.ok()){row.outcome='error-'+res.status();throw Error('response');}
    verifyRequest(sent,body,instruction,{model,effort});
    if(body.pendingQuestion){
      await page.getByRole('dialog').waitFor();
      assert.equal(await btn('Применить предложение').count(),0);
      await page.locator('[data-model-phase="ready"][data-model-revision="'+body.id+'"]').waitFor({timeout:60000});
    }
    return decision;
   }
   async function apply(body,tag,expected,files){
    phase='preview';
    assert.equal(body.kind,'proposal');
    await page.locator('[data-model-phase="ready"][data-model-revision="'+body.id+'"]').waitFor({timeout:60000});
    const committed=page.waitForResponse(r=>r.url()===project+'/proposals/'+body.id+'/apply');
    await btn('Применить предложение').click();
    const res=await committed;assert.equal(res.status(),201);
    const rev=(await res.json()).project.revision;assert.ok(rev.snapshot.product);assert.ok(!rev.snapshot.product.sources?.length);if(rev.snapshot.product.spec?.assemblies?.length)row.errors.push('recipe-needs-independent-review');
    const hashes=(rev.snapshot.sourceInputs??[]).map(p=>p.sourceSha256);
    for(const f of files)assert.ok(hashes.includes(f.sha256),'Missing source in revision');
    if(tag==='first')assert.deepEqual(hashes,files.map(f=>f.sha256));
    phase='artifacts';
    const link=page.getByRole('link',{name:'Скачать B3D'});await link.waitFor();
    await page.locator('[data-model-phase="ready"][data-model-revision="'+rev.id+'"]').waitFor({timeout:60000});
    const source=project+'/revisions/'+rev.id;
    assert.equal(base+await link.getAttribute('href'),source+'/b3d');
    const dl=page.waitForEvent('download');await link.click();
    const bytes=await readFile(await (await dl).path());
    const ms=Date.now()-start;
    const scene=await(await page.request.get(source+'/scene')).json(),glb=await(await page.request.get(source+'/glb')).body();
    await writeFile(join(target,tag+'.b3d'),bytes);
    await writeFile(join(target,tag+'.glb'),glb);
    await writeFile(join(target,tag+'.json'),JSON.stringify(scene));
    await page.screenshot({path:join(target,tag+'.png')});
    const report={tag,hashes,revision:rev.id,ms,panels:scene.panels.length,b3d:hash(bytes),glb:hash(glb),model:rev.snapshot.product.checks,
      visual:rev.snapshot.product.visual,structural:false,readback:false};
    row.artifacts.push(report);
    phase='readback';verifyB3dParts(bytes,scene);verifyGlbParts(glb,scene);
    report.readback=true;
    phase='expected';
    if(expected){
      try{report.evidence=verifyReferenceEvidence(scene,expected);report.structural=true}
      catch(e){report.reason=String(e.message).slice(0,320)}
    }else report.structural='intermediate';
    await save();
    return {scene,report,source};
   }
   let first,previous;
   const requirements=[c,...c.refinements??[],...c.edits??[]];
   for(const [i,step] of steps.entries()){
     phase='inputs';await attach(step.files);
     let instruction=step.instruction;
     let response=await ask(instruction);
     for(const answer of step.answers){
       if(response.kind!=='clarify')break;
       await btn('Позже').click();await page.getByRole('dialog').waitFor({state:'hidden'});
       instruction+='\n'+answer;
       response=await ask(instruction);
     }
     if(response.kind==='clarify'){
       if(first&&c.archivedTurns&&i+1<steps.length){
         await page.getByRole('dialog').waitFor();
         await page.screenshot({path:join(target,'question-'+i+'.png')});
         await btn('Позже').click();
         await page.getByRole('dialog').waitFor({state:'hidden'});
         row.errors.push('archived-clarification-needs-review');
         continue;
       }
       row.outcome='clarify';break;
     }
     const check=requirements[i];
     const current=await apply(response,i?'edit-'+i:'first',expectedAt(c,i),step.files);
     if(!first)first=current;
     if(i>(c.refinements?.length??0)&&!check.expected)row.errors.push('edit-needs-independent-expectations');
     if(previous&&check.allowed){
       try{current.report.changes=verifyScopedEdit(previous.scene,current.scene,check.allowed);}
       catch(e){row.errors.push('changed-outside-scope');current.report.editError=e.message.slice(0,280);}
     }
     previous=current;
   }
   if(first&&steps.length===1&&!c.archivedTurns){
     const probe=finishProbe(first.scene);
     if(probe){
       const next=await ask(probe.instruction);
       if(next.kind==='clarify')row.outcome='clarify';
       else{
         const edit=await apply(next,'edit-1',probe.expected,[]);
         try{edit.report.changes=verifyFinishProbe(first.scene,edit.scene);}
         catch(e){row.errors.push('changed-outside-scope');edit.report.editError=e.message.slice(0,280);}
       }
       row.finishProbe=true;
     }
   }
   if(first)row.originalPreserved=hash(await(await page.request.get(first.source+'/b3d')).body())===first.report.b3d;
   if(row.outcome==='open')row.outcome=classifyTrial(row,steps.length+Number(!!row.finishProbe),c.refinements?.length);
  }catch(e){if(e.message==='QUOTA')throw e;row.phase=phase;if(row.outcome==='open')row.outcome='error';row.diagnostic=String(e.message).slice(0,380)}
  finally{
    row.elapsedMs=Date.now()-elapsed;
    if(staging){
      try{
        row.after=await inspectDeployment(revision);
        verifyDeployment(row);
      }catch(e){
        row.outcome='unverified-deployment';
        await save();
        throw e;
      }
    }
    await save();await page.screenshot({path:join(target,'last.png')}).catch(()=>{});await page.close();
    console.log(c.key,row.outcome,row.turns.length,row.artifacts.length,row.elapsedMs);
  }
  if(row.turns.at(-1)?.status===429)throw Error('Rate limited. Remaining trials have not run.');
 }
}finally{await browser.close()}
