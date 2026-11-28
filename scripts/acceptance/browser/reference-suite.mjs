import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import gltfValidator from 'gltf-validator';
import { hashBytes, inspectB3d, inspectGlb } from '../artifacts.mjs';
import { measureCompound, parseCompoundConstruction, parseCompoundFixture } from '../compound-fixture.mjs';
import { verifyReferenceEvidence, verifyScopedEdit } from '../reference-evidence.mjs';
import { visibleFeatureFixtureSchema, verifyVisibleRegionDeclaration } from '../visible-feature-fixture.mjs';
import { createProject, download, get, safeCalls, waitForTurn, waitForViewerModel, waitRevision } from './driver.mjs';
import { checkBuildTime, localEditLimitMs, measureBuildTime, measureTurnTime, provenMaxObservation } from './timing.mjs';

const sleep = ms => new Promise(r => setTimeout(r,ms));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const tab = (page,name) => page.getByRole('tab',{name,exact:true}).click();
const sourceTextHash = text => hashBytes(Buffer.from(text.trim().replace(/\r\n/gu,'\n')));

export async function readReferenceSuite(root) {
  const manifest=JSON.parse(await readFile(join(root,'manifest.json'),'utf8'));
  assert.equal(manifest.version,1);
  assert.ok(manifest.cases?.length && new Set(manifest.cases.map(c=>c.key)).size===manifest.cases.length);
  for(const c of manifest.cases){
    assert.match(c.key,/^[A-Za-z0-9_-]+$/);
    assert.ok(c.prompt && c.expected?.rules?.length);
    if(c.projectName!==undefined)assert.ok(typeof c.projectName==='string' && c.projectName.length>0 && c.projectName===c.projectName.trim());
    if(c.sourceTextSha256!==undefined)assert.equal(c.sourceTextSha256,sourceTextHash(c.prompt),'The original message text changed.');
    const extra=c.refinements??[];
    assert.ok(Array.isArray(extra)&&extra.length<=2&&extra.every(step=>step.text&&Array.isArray(step.files)&&step.allowed?.length),
      'A follow-up reference needs an ordinary request, source files and a scoped change.');
    for(const f of [...c.files,...extra.flatMap(step=>step.files)]) {
      assert.equal(basename(f.path),f.path); assert.match(f.sha256,/^[0-9a-f]{64}$/);
      assert.equal(hashBytes(await readFile(join(root,f.path))),f.sha256,'Reference bytes changed.');
    }
    assert.ok(c.compoundConstruction===undefined || c.compoundProof,'A construction check needs signed compound assemblies.');
    for(const key of ['frozenProjection','visibleProof','shelfProof','stereoProof','legacyProjection','compoundProof']){
      if(!c[key])continue;
      assert.equal(basename(c[key]),c[key]);
      if(key==='visibleProof'||key==='compoundProof'||c[key+'Sha256']!==undefined){
        assert.match(c[key+'Sha256'],/^[0-9a-f]{64}$/u);
        const bytes=await readFile(join(root,c[key]));
        assert.equal(hashBytes(bytes),c[key+'Sha256'],'Independent calibration bytes changed.');
        if(key==='visibleProof') {
          const fixture=visibleFeatureFixtureSchema.parse(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u,'')));
          verifyVisibleRegionDeclaration(fixture,c.visibleProofRegions,c.files.map(file=>file.sha256),c.expected.features);
        } else if(key==='compoundProof') {
          const compound=parseCompoundFixture(bytes,c.files.map(file=>file.sha256));
          parseCompoundConstruction(c.compoundConstruction,compound);
        }
      }
    }
    const registeredGlass = c.expected.features?.some(feature=>feature.type==='seams'&&feature.sourceDatum);
    assert.ok(c.visibleProof || c.visibleProofRegions===undefined && !registeredGlass,'The signed regions need a visible proof file.');
  }
  return manifest;
}

function projectAsset(config,url,path) {
  const resolved=new URL(url,config.base);
  assert.ok(resolved.origin===config.base.origin&&resolved.pathname===path,'An artifact does not belong to the project and revision.');
}

async function verifiedSources(page,config,project,path,sourceTurnId,expected,previous) {
  const source=project.messages.find(message=>message.role==='user'&&message.id===sourceTurnId);
  assert.ok(source&&Array.isArray(source.images),'The source user message is missing.');
  assert.deepEqual(source.images.map(item=>item.name),expected.map(item=>item.name),'The ordered attachment names changed.');
  const seen=new Set();
  for(const image of source.images){
    assert.match(image.id,uuid);
    assert.ok(!seen.has(image.id),'An attachment was repeated.');
    seen.add(image.id);
    projectAsset(config,image.url,path+'/attachments/'+image.id);
  }
  const actual=await Promise.all(source.images.map(async (image,index)=>{
    const bytes=await (await get(page,config.base,image.url)).body(), sha256=hashBytes(bytes);
    assert.equal(sha256,expected[index].sha256,'A stored source attachment differs from its frozen input.');
    return {id:image.id,name:image.name,sha256};
  }));
  if(previous)assert.deepEqual(actual,previous,'The ordered source attachments changed between turns.');
  return actual;
}

async function turn(page,config,id,action,entry,expected) {
  const path='/api/web/projects/'+id, endpoint=action.retry?path+'/turns/'+action.retry+'/retry':path+'/messages';
  if(action.files?.length) {
    const [picker]=await Promise.all([page.waitForEvent('filechooser'),page.getByRole('button',{name:'Прикрепить фото',exact:true}).click()]);
    await picker.setFiles(action.files);
  }
  if(action.text) await page.getByRole('textbox',{name:/^(?:Сообщение|Напишите поправку)$/u}).fill(action.text);
  const requestMatches=request=>request.method()==='POST'&&new URL(request.url()).origin===config.base.origin&&
    new URL(request.url()).pathname===endpoint;
  const startedAt=new Date().toISOString(), start=performance.now();
  let response,turnId,metric,live,postRequests=0;
  const submitted=request=>{if(requestMatches(request))postRequests++;};
  page.on('request',submitted);
  try{
    [response]=await Promise.all([
      page.waitForResponse(r=>requestMatches(r.request())),
      page.getByRole('button',{name:action.button??'Отправить сообщение',exact:true}).filter({visible:true}).last().click(),
    ]);
    assert.equal(response.status(),202,'Submission was not accepted.');
    turnId=(await response.json()).turn?.id;assert.match(turnId,uuid);
    if(action.retry)assert.equal(turnId,action.retry);
    entry.sourceTurnId??=turnId;
    metric={turnId,action:action.button?'button':'message',...(action.button&&{button:action.button})};entry.turns.push(metric);
    await config.record();
    live=await waitForTurn(page,path,turnId,config.idleMs);
    assert.equal(postRequests,1,'One user action must submit exactly one turn.');
    metric.submissions=postRequests;
  }finally{page.off('request',submitted);}
  const project=(await(await get(page,config.base,path)).json()).project;
  const reply=project.messages.find(m=>m.id===turnId+'-reply');
  const user=project.messages.find(m=>m.id===turnId&&m.role==='user');
  assert.ok(user,'The accepted action has no user message.');
  if(action.text!==undefined)assert.equal(user.text.replace(/\r\n/gu,'\n'),action.text.trim().replace(/\r\n/gu,'\n'),
    'The stored source text differs from the submitted message.');
  if(turnId===entry.sourceTurnId)metric.sourceTextSha256=sourceTextHash(user.text);
  if(turnId!==entry.sourceTurnId&&!action.additional?.files.length)assert.deepEqual(user.images,[],'A follow-up unexpectedly replaced the attachments.');
  Object.assign(metric,{status:live.status,stages:live.stages,reply:reply?.text,error:project.error});
  if(reply?.dimensionReview?.state==='pending'){
    const {id,version,groups}=reply.dimensionReview;
    metric.pendingCard={id,version,groupsSha256:hashBytes(Buffer.from(JSON.stringify(groups)))};
  }
  const rev=project.revisions.find(r=>r.id===reply?.revisionId);
  let native;
  if(rev){
    assert.equal(project.activeRevisionId,rev.id);
    assert.match(rev.id,uuid);
    projectAsset(config,rev.bazis.url,path+'/revisions/'+rev.id+'/bazis');
    native=await(await get(page,config.base,rev.bazis.url)).body();
    Object.assign(metric,{revisionId:rev.id,number:rev.number,sha256:hashBytes(native),bytes:native.length,ms:Math.round(performance.now()-start)});
  }else metric.ms=Math.round(performance.now()-start);
  const receipt=await(await get(page,config.base,path+'/turns/'+turnId+'/receipt')).json();
  assert.equal(receipt.turnId,turnId,'The provider ledger belongs to a different turn.');
  assert.ok(Array.isArray(receipt.calls),'No provider invocation ledger was returned.');
  const callStart=Date.parse(startedAt);
  const calls=receipt.calls.filter(call=>!action.retry||!Number.isFinite(Date.parse(call.startedAt))||Date.parse(call.startedAt)>=callStart-1);
  metric.calls=safeCalls(calls).map(({modelId,...call})=>({...call,model:modelId}));
  if(receipt.execution)metric.execution=receipt.execution;
  if(receipt.execution==='local-parameters'||action.confirmation)assert.deepEqual(metric.calls,[],'A local turn called the model.');
  metric.timing=measureTurnTime(metric.ms,startedAt,metric.calls,{real:config.mode!=='ci'});
  metric.sourceAttachments=await verifiedSources(page,config,project,path,entry.sourceTurnId,expected,entry.sourceAttachments);
  entry.sourceAttachments??=metric.sourceAttachments;
  entry.sourceHashes=entry.sourceAttachments.map(item=>item.sha256);
  if(action.additional){
    const attachments=await verifiedSources(page,config,project,path,turnId,action.additional.files);
    metric.refinement={index:action.additional.index,textSha256:hashBytes(Buffer.from(user.text.replace(/\r\n/gu,'\n'))),attachments};
  }
  const additional=entry.turns.filter(t=>t.refinement);
  for(const prior of additional.filter(t=>t!==metric)) {
    await verifiedSources(page,config,project,path,prior.turnId,prior.refinement.attachments,prior.refinement.attachments);
  }
  const sourceIds=[...entry.sourceAttachments,...additional.flatMap(t=>t.refinement.attachments)].map(item=>item.id);
  assert.equal(new Set(sourceIds).size,sourceIds.length,'Two attached files share an identity.');
  if(action.confirmation){
    assert.ok(rev?.dimensionProvenance,'The confirmed card has no published provenance.');
    assert.equal(rev.dimensionProvenance.id,action.confirmation.id,'A different card was used for the published revision.');
    assert.equal(rev.dimensionProvenance.version,action.confirmation.version,'A different card version was confirmed.');
    assert.deepEqual(rev.dimensionProvenance.groups,action.confirmation.groups,'The approved dimensions changed at export.');
    assert.deepEqual(rev.dimensionProvenance.sourceAttachmentIds,sourceIds,
      'The confirmed card refers to a different ordered source set.');
    metric.confirmation={id:rev.dimensionProvenance.id,version:rev.dimensionProvenance.version,
      groupsSha256:hashBytes(Buffer.from(JSON.stringify(rev.dimensionProvenance.groups))),
      sourceAttachmentIds:rev.dimensionProvenance.sourceAttachmentIds};
  }
  if(rev)return {rev,native,project,metric,reply};
  if(live.status!=='clarify')throw Error(project.error??reply?.text??'No revision was published.');
  return {project,reply,metric};
}

async function capture(page,config,result,dir) {
  await mkdir(dir,{recursive:true});
  const {rev,native,project,metric}=result;
  const path='/api/web/projects/'+project.id+'/revisions/'+rev.id;
  for(const [url,name] of [[rev.sceneUrl,'scene'],[rev.glb.url,'glb'],[rev.estimateUrl,'estimate']])projectAsset(config,url,path+'/'+name);
  await waitRevision(page,rev);
  await tab(page,'В Базис');
  assert.ok((await download(page,page.getByRole('link',{name:'Скачать B3D',exact:true}),'.b3d')).equals(native),'The B3D button downloaded a different file.');
  const [scene,glb,estimate]=await Promise.all([
    get(page,config.base,rev.sceneUrl).then(r=>r.json()),get(page,config.base,rev.glb.url).then(r=>r.body()),
    get(page,config.base,rev.estimateUrl).then(r=>r.json()),
  ]);
  const sceneJson=JSON.stringify(scene), approved=rev.dimensionProvenance&&JSON.stringify(rev.dimensionProvenance);
  await Promise.all([writeFile(join(dir,'scene.json'),sceneJson),writeFile(join(dir,'estimate.json'),JSON.stringify(estimate)),
    writeFile(join(dir,'model.b3d'),native),writeFile(join(dir,'preview.glb'),glb)]);
  if(approved)await writeFile(join(dir,'approved-dimensions.json'),approved);
  const parsed={b3d:inspectB3d(native,scene,{complex:true}),glb:inspectGlb(glb,scene)};
  const standard=await gltfValidator.validateBytes(glb,{uri:'preview.glb',maxIssues:30});
  assert.equal(standard.issues.numErrors,0,'Khronos glTF validation: '+standard.issues.messages.filter(m=>m.severity===0).map(m=>m.code).join(', '));
  parsed.glb.standardErrors=standard.issues.numErrors;
  metric.capture={revisionId:rev.id,number:rev.number,b3dSha256:parsed.b3d.sha256,glbSha256:parsed.glb.sha256,
    sceneSha256:hashBytes(Buffer.from(sceneJson)),parts:parsed.b3d.parts,khronosErrors:standard.issues.numErrors,
    ...(approved&&{approvedSha256:hashBytes(Buffer.from(approved))})};
  return {scene,parsed};
}

async function preserveHistory(page,config,result,history) {
  const snapshots=await Promise.all(history.map(async ({rev,metric})=>{
    const [native,glb,scene]=await Promise.all([
      get(page,config.base,rev.bazis.url).then(r=>r.body()), get(page,config.base,rev.glb.url).then(r=>r.body()),
      get(page,config.base,rev.sceneUrl).then(r=>r.json()),
    ]);
    const {revisionId,number}=metric.capture;
    const observed={revisionId,number,b3dSha256:hashBytes(native),glbSha256:hashBytes(glb),sceneSha256:hashBytes(Buffer.from(JSON.stringify(scene)))};
    for(const key of ['b3dSha256','glbSha256','sceneSha256'])assert.equal(observed[key],metric.capture[key],'An archived revision changed.');
    return observed;
  }));
  result.metric.preservedRevisions=snapshots;
  history.push(result);
}

export async function inspectDrawersInViewer(page,scene,revision) {
  await tab(page,'3D');
  const canvas=await waitForViewerModel(page,scene,revision);
  // Exercise the camera gesture before changing to the measured front view.
  const box=await canvas.boundingBox();
  assert.ok(box,'The 3D canvas has no visible bounds.');
  const {x,y,width,height}=box;
  await page.mouse.move(x+width*.45,y+height*.48); await page.mouse.down();
  await page.mouse.move(x+width*.58,y+height*.53,{steps:9});await page.mouse.up();
  await page.getByRole('button',{name:'Спереди',exact:true}).click();
  await sleep(420);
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
    await sleep(440);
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
  await mkdir(dir,{recursive:true});entry.turns??=[];delete entry.sourceHashes;
  const compound=fixture.compoundProof && parseCompoundFixture(await readFile(join(config.root,fixture.compoundProof)),
    fixture.files.map(file=>file.sha256));
  const f=await Promise.all(fixture.files.map(async a=>({name:a.name,mimeType:a.type,buffer:await readFile(join(config.root,a.path))})));
  const id=existing?.projectId??await createProject(page,config.base,entry,config.record,fixture.projectName);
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
  let result=await turn(page,config,id,existing?{button:'Повторить отправку',retry:existing.turnId}:{text:fixture.prompt,files:f},entry,fixture.files);
  if(existing&&!result.rev)throw Error('The approved original did not publish a revision. '+(result.reply?.text??''));
  const corrections=existing?[]:[...(fixture.corrections??[])], clarified=existing?[]:[...(fixture.replies??[])],
    refinements=existing?[]:(fixture.refinements??[]);
  let nextRefinement=0, priorToRefinement;
  let first;const history=[];
  while(entry.turns.length<=3){
    if(result.rev){
      first=await capture(page,config,result,join(dir,'revision-'+result.rev.number));
      await preserveHistory(page,config,result,history);
      if(priorToRefinement){
        const scope=verifyScopedEdit(priorToRefinement.scene,first.scene,refinements[nextRefinement-1].allowed);
        const step=entry.turns.find(t=>t.refinement?.index===nextRefinement-1);
        assert(step);
        step.refinement.result={revisionId:result.rev.id,scope};
        priorToRefinement=undefined;
      }
      if(nextRefinement<refinements.length){
        assert(entry.turns.length<3,'The supplemental photo would exceed three user messages.');
        const index=nextRefinement++, step=refinements[index];
        priorToRefinement=first;
        const files=await Promise.all(step.files.map(async file=>({name:file.name,mimeType:file.type,buffer:await readFile(join(config.root,file.path))})));
        result=await turn(page,config,id,{text:step.text,files,additional:{index,files:step.files}},entry,fixture.files);
        first=undefined;
        continue;
      }
      try {
        if(compound){
          const measurements=measureCompound(first.scene,compound,{deferClearances:fixture.compoundConstruction?.some(check=>check.type==='desk-underframe')});
          const closest=measurements.toSorted((a,b)=>a.issues.length-b.issues.length)[0];
          result.metric.compoundStructure=closest;
          assert.ok(closest.pass,'Compound construction differs at '+closest.issues.map(issue=>issue.id).join(', '));
        }
        entry.measured=verifyReferenceEvidence(first.scene,fixture.expected);
        break;
      }
      catch(error){
        if(!corrections.length||entry.turns.length>=3)throw error;
        entry.turns.at(-1).mismatch=error.message;
        result=await turn(page,config,id,{text:corrections.shift()},entry,fixture.files);first=undefined;continue;
      }
    }
    if(entry.turns.length>=3)throw Error('No verified revision in three requests. '+(result.reply?.text??''));
    const awaitingConfirmation=result.reply?.dimensionReview?.state==='pending';
    const action=clarified.length?clarified.shift():awaitingConfirmation?{button:'Да, построить'}:undefined;
    if(!action)throw Error('Unresolved question: '+(result.reply?.text??''));
    if(action.button==='Да, построить')assert.ok(awaitingConfirmation,'There is no pending card to confirm.');
    result=await turn(page,config,id,{...action,...(action.button==='Да, построить'&&{confirmation:result.reply.dimensionReview})},entry,fixture.files);
  }
  assert.ok(first&&entry.measured,'No verified first model.');
  assert.equal(nextRefinement,refinements.length,'Missing supplemental reference turn.');
  entry.requestsToVerified=entry.turns.length;
  Object.assign(entry,measureBuildTime(entry.turns));entry.artifacts=first.parsed;
  if(fixture.nativeMaterials){
    const url=result.rev.bazis.packageUrl;
    projectAsset(config,url,path+'/revisions/'+result.rev.id+'/bazis-package');
    await tab(page,'В Базис');
    const pkg=await download(page,page.getByRole('link',{name:'Скачать B3D с материалами',exact:true}),'.zip');
    assert(pkg.length>result.native.length && pkg.subarray(0,2).toString()==='PK','The materials package did not download.');
    await writeFile(join(dir,'revision-'+result.rev.number,'materials.zip'),pkg);
    entry.materialPackage={revisionId:result.rev.id,bytes:pkg.length,sha256:hashBytes(pkg)};
  }
  checkBuildTime(entry,fixture.maxBuildMs);
  if(fixture.visionRequired!==false) assert.ok(entry.turns.flatMap(t=>t.calls).some(provenMaxObservation),'Missing a validated live max GLM observation.');
  if(fixture.openDrawers) {
    entry.individuallyOpened=await inspectDrawersInViewer(page,first.scene,result.rev);
  }else{
    await tab(page,'3D');
    await waitForViewerModel(page,first.scene,result.rev);
    const front=page.getByRole('button',{name:'Спереди',exact:true});
    await front.click();
    await front.and(page.locator('[aria-pressed="true"]')).waitFor({state:'visible'});
  }
  let prior=first.scene;
  for(const edit of existing?[]:(fixture.edits??[])) {
    result=await turn(page,config,id,{text:edit.text},entry,fixture.files);
    assert.ok(result.rev,'The edit did not publish a new revision.');
    const file=await capture(page,config,result,join(dir,'revision-'+result.rev.number));
    await preserveHistory(page,config,result,history);
    const metric=entry.turns.at(-1);
    metric.edit=verifyReferenceEvidence(file.scene,edit.expected);
    metric.scope=verifyScopedEdit(prior,file.scene,edit.allowed);
    if(edit.local){assert.equal(metric.calls.length,0,'Numeric or unambiguous material edit called a model.');
      assert.ok(metric.ms>0&&metric.ms<=localEditLimitMs,'Local edit took '+metric.ms+' ms.');}
    if(edit.replyItems)assert.ok((metric.reply??'').trim().split(/\n+/u).length<=edit.replyItems+1,'The edit reply contains unrelated paragraphs.');
    prior=file.scene;
  }
  entry.status='passed';await config.record();
}
