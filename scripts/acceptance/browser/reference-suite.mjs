import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import gltfValidator from 'gltf-validator';
import { hashBytes, inspectB3d, inspectGlb } from '../artifacts.mjs';
import { verifyReferenceEvidence, verifyScopedEdit } from '../reference-evidence.mjs';
import { createProject, download, get, verifyRender, waitForTurn, waitRevision } from './driver.mjs';

const sleep = ms => new Promise(r => setTimeout(r,ms));
const uuid = /^[a-f0-9-]{36}$/iu;
const tab = (page,name) => page.getByRole('tab',{name,exact:true}).click();

export async function readReferenceSuite(root) {
  const manifest=JSON.parse(await readFile(join(root,'manifest.json'),'utf8'));
  assert.equal(manifest.version,1);
  assert.ok(manifest.cases?.length && new Set(manifest.cases.map(c=>c.key)).size===manifest.cases.length);
  for(const c of manifest.cases){
    assert.match(c.key,/^[A-Za-z0-9_-]+$/);
    assert.ok(c.prompt && c.expected?.rules?.length);
    for(const f of c.files) {
      assert.equal(basename(f.path),f.path); assert.match(f.sha256,/^[0-9a-f]{64}$/);
      assert.equal(hashBytes(await readFile(join(root,f.path))),f.sha256,'Reference bytes changed.');
    }
  }
  return manifest;
}

async function turn(page,config,id,action,entry) {
  const path='/api/web/projects/'+id, endpoint=action.retry?path+'/turns/'+action.retry+'/retry':path+'/messages';
  if(action.files?.length) {
    const [picker]=await Promise.all([page.waitForEvent('filechooser'),page.getByRole('button',{name:'Прикрепить фото',exact:true}).click()]);
    await picker.setFiles(action.files);
  }
  if(action.text) await page.getByRole('textbox',{name:/^(?:Сообщение|Напишите поправку)$/u}).fill(action.text);
  const start=performance.now(), [response]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).origin===config.base.origin && new URL(r.url()).pathname===endpoint && r.request().method()==='POST'),
    page.getByRole('button',{name: action.button??'Отправить сообщение', exact:true}).filter({visible:true}).last().click(),
  ]);
  assert.equal(response.status(),202,'Submission was not accepted.');
  const turnId=(await response.json()).turn?.id; assert.match(turnId,uuid);
  if(action.retry) assert.equal(turnId,action.retry);
  const metric={turnId,action:action.button?'button':'message'}; entry.turns.push(metric);
  await config.record();
  const live=await waitForTurn(page,path,turnId,config.idleMs);
  const project=(await(await get(page,config.base,path)).json()).project;
  const reply=project.messages.find(m=>m.id===turnId+'-reply');
  const receipt=await(await get(page,config.base,path+'/turns/'+turnId+'/receipt')).json();
  const callStart=action.retry?Date.parse(response.headers().date??'')-1000:0;
  const calls=receipt.calls.filter(c=>!callStart||Date.parse(c.startedAt)>=callStart);
  Object.assign(metric,{status:live.status,stages:live.stages,calls:calls.map(c=>({model:c.modelId,status:c.status,stage:c.stage,
    operation:c.operation,durationMs:c.durationMs,usage:c.usage})),reply:reply?.text,error:project.error});
  const rev=project.revisions.find(r=>r.id===reply?.revisionId);
  if(rev){
    assert.equal(project.activeRevisionId,rev.id);
    const native=await(await get(page,config.base,rev.bazis.url)).body();
    Object.assign(metric,{revisionId:rev.id,number:rev.number,sha256:hashBytes(native),bytes:native.length,ms:Math.round(performance.now()-start)});
    return {rev,native,project,metric,reply};
  }
  metric.ms=Math.round(performance.now()-start);
  if(live.status!=='clarify')throw Error(project.error??reply?.text??'No revision was published.');
  return {project,reply,metric};
}

async function capture(page,config,result,dir) {
  await mkdir(dir,{recursive:true});
  const {rev,native}=result;
  await waitRevision(page,rev);
  await tab(page,'В Базис');
  assert.ok((await download(page,page.getByRole('link',{name:'Скачать B3D',exact:true}),'.b3d')).equals(native),'The B3D button downloaded a different file.');
  const [scene,glb,estimate]=await Promise.all([
    get(page,config.base,rev.sceneUrl).then(r=>r.json()),get(page,config.base,rev.glb.url).then(r=>r.body()),
    get(page,config.base,rev.estimateUrl).then(r=>r.json()),
  ]);
  await Promise.all([writeFile(join(dir,'scene.json'),JSON.stringify(scene)),writeFile(join(dir,'estimate.json'),JSON.stringify(estimate)),
    writeFile(join(dir,'model.b3d'),native),writeFile(join(dir,'preview.glb'),glb)]);
  if(rev.dimensionProvenance)await writeFile(join(dir,'approved-dimensions.json'),JSON.stringify(rev.dimensionProvenance));
  const parsed={b3d:inspectB3d(native,scene,{complex:true}),glb:inspectGlb(glb,scene)};
  const standard=await gltfValidator.validateBytes(glb,{uri:'preview.glb',maxIssues:30});
  assert.equal(standard.issues.numErrors,0,'Khronos glTF validation: '+standard.issues.messages.filter(m=>m.severity===0).map(m=>m.code).join(', '));
  parsed.glb.standardErrors=standard.issues.numErrors;
  return {scene,parsed};
}

export async function inspectDrawersInViewer(page,scene,dir) {
  await tab(page,'3D');
  const host=page.locator('.viewport-host[data-model-phase="ready"]');
  const canvas=host.locator('canvas').first(); await canvas.waitFor({timeout:60000});
  // Exercise the camera gesture before changing to the measured front view.
  const {x,y,width,height}=await canvas.boundingBox();
  await page.mouse.move(x+width*.45,y+height*.48); await page.mouse.down();
  await page.mouse.move(x+width*.58,y+height*.53,{steps:9});await page.mouse.up();
  await page.getByRole('button',{name:'Спереди',exact:true}).click();
  await sleep(420);
  await host.screenshot({path:join(dir,'front.png')});
  const drawerFronts=scene.panels.filter(p=>p.role==='drawer-front').sort((a,b)=>a.min[0]-b.min[0]);
  assert.equal(drawerFronts.length,2);
  const status=page.locator('.model-commands [role="status"]');
  const menu=page.getByRole('menu',{name:/^Действия с деталью/u});
  const picked=[];
  for(const front of drawerFronts){
    let found=false;
    for(const v of [.5,.25,.18,.3,.12,.42,.6,.7,.8,.9]) {
      for(const u of [.28,.72,.39,.61,.33,.67,.44,.56]){
        await page.keyboard.press('Escape');await page.mouse.click(x+u*width,y+v*height);
        if((await menu.getAttribute('aria-label',{timeout:160}).catch(()=>''))==='Действия с деталью '+front.name){
          const open=menu.getByRole('menuitem',{name:'Открыть',exact:true});
          if(await open.isVisible()){await open.click();found=true;break;}
        }
      }
      if(found)break;
    }
    assert.ok(found,'Could not open the selected drawer in the 3D viewport: '+front.name);
    await status.filter({hasText:'Открыто 1 из 2'}).waitFor({state:'attached'});
    await sleep(440);await host.screenshot({path:join(dir,'drawer-'+(picked.length+1)+'.png')});
    await page.getByRole('button',{name:'Открыть всё',exact:true}).click();
    await status.filter({hasText:'Открыто 2 из 2'}).waitFor({state:'attached'});
    await page.getByRole('button',{name:'Закрыть всё',exact:true}).click();
    await status.filter({hasText:'Открыто 0 из 2'}).waitFor({state:'attached'});await sleep(440);
    picked.push(front.id);
  }
  return picked;
}

export async function exerciseReference(page,config,fixture,entry,{existing}={}) {
  const dir=join(config.output,fixture.key);
  await mkdir(dir,{recursive:true});entry.turns??=[];
  const f=await Promise.all(fixture.files.map(async a=>({name:a.name,mimeType:a.type,buffer:await readFile(join(config.root,a.path))})));
  const id=existing?.projectId??await createProject(page,config.base,entry,config.record);
  entry.projectId=id;const path='/api/web/projects/'+id;
  if(existing){
    await page.goto(new URL('?project='+id,config.base).href,{waitUntil:'domcontentloaded'});
    const {project}=await(await get(page,config.base,path)).json();
    assert.equal(project.revisions.length,0,'The employee already has a revision.');
    const original=project.messages.find(m=>m.id===existing.turnId && m.retry);
    assert.equal(original?.text,fixture.prompt,'The employee request changed.');
    assert.equal(original.images?.length,f.length);
    for(const [i,image] of original.images.entries())assert.equal(hashBytes(await(await get(page,config.base,image.url)).body()),fixture.files[i].sha256);
  }
  let result=await turn(page,config,id,existing?{button:'Повторить отправку',retry:existing.turnId}:{text:fixture.prompt,files:f},entry);
  const corrections=[...(fixture.corrections??[])], clarified=[...(fixture.replies??[])];
  let first;
  while(entry.turns.length<=3){
    if(result.rev){
      first=await capture(page,config,result,join(dir,'revision-'+result.rev.number));
      try {entry.measured=verifyReferenceEvidence(first.scene,fixture.expected);break;}
      catch(error){
        if(!corrections.length||entry.turns.length>=3)throw error;
        entry.turns.at(-1).mismatch=error.message;
        result=await turn(page,config,id,{text:corrections.shift()},entry);first=undefined;continue;
      }
    }
    if(entry.turns.length>=3)throw Error('No verified revision in three requests. '+(result.reply?.text??''));
    const awaitingConfirmation=result.reply?.dimensionReview?.state==='pending';
    const action=awaitingConfirmation&&!clarified[0]?.text?{button:'Да, построить'}:clarified.shift();
    if(!action)throw Error('Unresolved question: '+(result.reply?.text??''));
    result=await turn(page,config,id,action,entry);
  }
  assert.ok(first&&entry.measured,'No verified first model.');
  entry.requestsToVerified=entry.turns.length;
  entry.activeMs=entry.turns.reduce((s,m)=>s+m.ms,0);entry.artifacts=first.parsed;
  if(fixture.maxBuildMs)assert.ok(entry.activeMs<fixture.maxBuildMs,
    'Verified B3D took '+entry.activeMs+' ms; the expected budget is below '+fixture.maxBuildMs+' ms.');
  if(fixture.visionRequired!==false) assert.ok(entry.turns.flatMap(t=>t.calls).some(c=>c.model==='glm-5.3-flash'&&c.status==='completed'&&c.operation),'Missing a validated live GLM observation.');
  if(fixture.openDrawers) {
    entry.individuallyOpened=await inspectDrawersInViewer(page,first.scene,dir);
    entry.png=await verifyRender(page,dir);
  }else{
    await tab(page,'3D');const view=page.locator('.viewport-host[data-model-phase="ready"]');
    await view.locator('canvas').first().waitFor({timeout:60000});await page.getByRole('button',{name:'Спереди',exact:true}).click();
    await sleep(350);await view.screenshot({path:join(dir,'front.png')});
  }
  const history=new Map([[result.rev.bazis.url,result.native]]);
  let prior=first.scene;
  for(const edit of existing?[]:(fixture.edits??[])) {
    result=await turn(page,config,id,{text:edit.text},entry);
    assert.ok(result.rev,'The edit did not publish a new revision.');
    const file=await capture(page,config,result,join(dir,'revision-'+result.rev.number));
    const metric=entry.turns.at(-1);
    metric.edit=verifyReferenceEvidence(file.scene,edit.expected);
    metric.scope=verifyScopedEdit(prior,file.scene,edit.allowed);
    if(edit.local){assert.equal(metric.calls.length,0,'Numeric or unambiguous material edit called a model.');assert.ok(metric.ms<=5000,'Local edit took '+metric.ms+' ms.');}
    if(edit.replyItems)assert.ok((metric.reply??'').trim().split(/\n+/u).length<=edit.replyItems+1,'The edit reply contains unrelated paragraphs.');
    for(const [url,bytes] of history)assert.ok((await(await get(page,config.base,url)).body()).equals(bytes),'An archived B3D was rewritten.');
    history.set(result.rev.bazis.url,result.native);prior=file.scene;
  }
  entry.status='passed';await config.record();
}
