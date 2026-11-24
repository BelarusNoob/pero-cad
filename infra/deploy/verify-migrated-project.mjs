// Browser acceptance of a previously published CAD revision after restoring the database.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
const { values }=parseArgs({options:{project:{type:'string'},revision:{type:'string'},sha256:{type:'string'},output:{type:'string'}}});
assert.match(values.project??'',/^[a-f0-9-]{36}$/);assert.match(values.revision??'',/^\d+$/);assert.match(values.sha256??'',/^[a-f0-9]{64}$/);
const { chromium }=createRequire(process.env.PERO_QA_PACKAGE??'/deps/package.json')('playwright');
const origin='https://cad.peromebel.by';
const browser=await chromium.launch({headless:true,executablePath:process.env.PERO_ACCEPTANCE_CHROME||undefined,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
try {
  const context=await browser.newContext({acceptDownloads:true,viewport:{width:1360,height:850}});
  const page=await context.newPage();page.setDefaultTimeout(30000);
  let headers={};
  if(process.env.PERO_ACCEPTANCE_PROBE_FILE){
    const probe=(await readFile(process.env.PERO_ACCEPTANCE_PROBE_FILE,'utf8')).trim();
    const {installProbe,releaseProbeHeaders}=await import(process.env.PERO_QA_DRIVER??new URL('../../scripts/acceptance/browser/driver.mjs',import.meta.url).href);
    await installProbe(context,page,new URL(origin),probe);
    headers=releaseProbeHeaders(origin,probe);
  }
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  const teamForm=page.getByRole('region',{name:'Вход в PERO'});
  const signInButton=page.getByRole('button',{name:'Войти',exact:true}).first();
  await signInButton.waitFor({state:'visible'});
  if(!await teamForm.isVisible())await signInButton.click();
  const form=await teamForm.isVisible()?teamForm:page.getByRole('dialog',{name:'Вход в PERO'});
  const invite=(await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE??'/run/qa/invite','utf8')).trim();
  await form.getByLabel('Код приглашения').fill(invite);
  const login=page.waitForResponse(r=>r.url()===origin+'/api/web/session'&&r.request().method()==='POST');
  await form.getByRole('button',{name:'Войти',exact:true}).click();
  assert.equal((await login).status(),200,'Employee login failed');
  await page.goto(origin+'/?project='+values.project,{waitUntil:'domcontentloaded'});
  const resp=await context.request.get(origin+'/api/web/projects/'+values.project,{maxRedirects:0,headers});
  assert.equal(resp.status(),200);const {project}=await resp.json();
  const rev=project.revisions.find(r=>r.number===Number(values.revision));assert.ok(rev,'Archived revision missing');
  if(project.activeRevisionId!==rev.id){
    await page.locator('select').filter({has:page.locator('option[value="'+rev.id+'"]')}).selectOption(rev.id);
  }
  await page.getByRole('tab',{name:'В Базис',exact:true}).click();
  const download=page.waitForEvent('download');
  await page.getByRole('link',{name:'Скачать B3D',exact:true}).click();
  const f=await download; const bytes=await readFile(await f.path());const digest=createHash('sha256').update(bytes).digest('hex');
  assert.equal(bytes.toString('ascii',0,4),'BZ85');assert.equal(digest,values.sha256,'Migrated B3D differs');
  await mkdir(values.output,{recursive:true,mode:0o700});
  const report={status:'passed',domain:origin,acceptanceGate:!!process.env.PERO_ACCEPTANCE_PROBE_FILE,projectId:project.id,revision:rev.number,revisionId:rev.id,b3dBytes:bytes.length,b3dSha256:digest,checkedAt:new Date().toISOString()};
  await writeFile(join(values.output,'migrated-revision.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify(report));
}finally{await browser.close();}
