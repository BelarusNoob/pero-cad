import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, checkpointKey, compileWebModel, materialOptions, webSpecSchema } from '@bazis/web-model';
import type { ProviderCallReceipt, WebTurnInput, WebTurnResult } from '@bazis/web-model';
import type { ActivityFeed } from '../../apps/api/src/web/activity.js';
import type { WebStore } from '../../apps/api/src/web/storage.js';
import type { Job, Outcome, ReviewAttachment, WebRuntime, WebSpec } from '../../apps/api/src/web/types.js';
import { createWebWorker } from '../../apps/api/src/web/worker.js';
import { beginProviderReceipt } from '../../packages/web-model/src/provider-receipt.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';

const sha = (data:Buffer)=>createHash('sha256').update(data).digest('hex');
const projectId = randomUUID(), turnId = randomUUID();
const image = 'registry.invalid/qa@sha256:' + 'a'.repeat(64);
const sourceBytes = ['Render image bytes','Technical specification bytes'].map(text=>Buffer.from(text));
const expected = {rules:[
  {label:'У фасадов три фрезерованных пояска',roles:['drawer-front'],count:2,milling:3},
  {label:'Корпус из эмалированного МДФ',roles:['side-l','side-r','top','bottom'],material:'МДФ.*эмал',count:4},
]};
const original = webSpecSchema.parse({version:1,name:'Подвесная консоль',modules:[{
  id:'console',name:'Корпус',width:1100,height:240,depth:350,y:800,
  drawers:2,partitions:1,drawerLayout:'side-by-side',boardMaterial:'board-enamel-ivory',frontMaterial:'front-enamel-ivory',
  frontMilling:{count:3,inset:14,spacing:11,profile:[[-2,0],[-1,2],[1,2],[2,0]]},
}]});
const images:ReviewAttachment[] = sourceBytes.map((bytes,index)=>({
  name:`source-${index+1}.png`,mimeType:'image/png',source:'current',sourceTurnId:turnId,sourceImageNumber:index+1,
  attachmentId:randomUUID(),byteLength:bytes.length,data:bytes.toString('base64'),contentHash:sha(bytes),
}));

let directory:string;
beforeEach(async()=>{
  directory=await mkdtemp(join(tmpdir(),'pero-release-proof-test-'));
  vi.stubEnv('PERO_CAD_RELEASE_IMAGE',image);
  vi.stubEnv('PERO_CAD_RELEASE_RETRY_FILE',join(directory,'permit.json'));
});
afterEach(async()=>{
  vi.unstubAllEnvs();
  // The test owns this unique directory and the one named file in it.
  await rm(join(directory,'permit.json'),{force:true});
  await rmdir(directory);
});

async function makePermit(fields:Record<string,unknown>={}) {
  const bytes=Buffer.from(JSON.stringify({version:1,image,projectId,turnId,generation:2,
    expiresAt:new Date(Date.now()+20_000).toISOString(),expected,ownerSha256:'b'.repeat(64),
    requestHash:'c'.repeat(64),sourceHashes:sourceBytes.map(sha),...fields}));
  await writeFile(join(directory,'permit.json'),bytes);
  return sha(bytes);
}

async function processOriginal(releaseVerification:string|undefined, spec:WebSpec,
  options:{attachments?:ReviewAttachment[];native?:true;answer?:true;receipt?:'validated';oldPlan?:true}={}) {
  const job:Job={ id:turnId,project_id:projectId,lease_token:randomUUID(), lease_until:new Date(Date.now()+60_000),
    created_at:new Date(),attempts:1,request:{kind:'chat',text:'Соберите эту консоль.',retryGeneration:3,releaseVerification} };
  let finish!: (outcome:Outcome)=>void;
  const completion=new Promise<Outcome>(resolve=>{finish=resolve;});
  const saveCheckpoint=vi.fn(async()=>{});
  const receipts:ProviderCallReceipt[]=[];
  const claimed=[job];
  const values=new Map<string,unknown>();
  if(options.oldPlan) values.set(checkpointKey('verified-construction-v2',image,undefined,undefined,
    job.request.text,undefined,images.map(source=>source.contentHash)),{kind:'propose',spec,text:'Старая сборка.'});
  const store={
    claim:async()=>claimed.shift(),history:async()=>[], currentRevision:async()=>undefined,
    dimensionReviewContext:async()=>undefined,images:async()=>options.attachments??images,
    checkpoints:async()=>({values,save:saveCheckpoint}),
    writeProviderReceipt:async(_:Job,receipt:ProviderCallReceipt)=>{receipts.push(receipt);},
    hasReleaseGlmReceipt:async(active:Job)=>active.lease_token===job.lease_token&&receipts.some(receipt=>
      receipt.providerId==='opencode-go'&&receipt.modelId==='glm-5.3-flash'&&receipt.status==='completed'&&
      receipt.validation==='command-validated'&&receipt.operation&&new Date(receipt.startedAt)>=job.created_at),
    finish:async(_:Job,result:Outcome)=>{finish(result);return true;},
  } as unknown as WebStore;
  const plan=vi.fn(async(_:WebTurnInput):Promise<WebTurnResult>=>{
    if (options.receipt==='validated') {
      const attempt=await beginProviderReceipt('opencode-go','glm-5.3-flash','reference');
      await attempt!.complete('command-validated',{operation:'furniture_perceive_casework'});
    }
    return options.answer?{kind:'answer',text:'Нужен ещё ракурс.'}:{kind:'propose',spec,text:'Консоль собрана.'};
  });
  const runtime:WebRuntime={
    plan,
    compile:spec=>compileWebModel(spec),demo:()=>spec,materials:materialOptions,changeMaterial:changeWebMaterial,
    listModels:async()=>({defaultId:'',models:[]}),
    exportB3d:async scene=>options.native?exportB3dBytesForTest(scene):Buffer.from('BZ85'),
  };
  const activity={claim:vi.fn(),publish:vi.fn(),release:vi.fn(),finish:vi.fn()} as unknown as ActivityFeed;
  const worker=createWebWorker(store,runtime,activity);
  worker.start();
  try {
    return {outcome:await completion,checkpoint:saveCheckpoint,plan};
  } finally {
    await worker.stop();
  }
}

describe('проверка разрешённого повтора до публикации',()=>{
  it.skipIf(!hasB3dExporter)('сохраняет редакцию с двумя исходными вложениями, фрезеровкой и подтверждённым корпусом',async()=>{
    const digest=await makePermit();
    const {outcome}=await processOriginal(digest,original,{native:true,receipt:'validated'});
    expect(outcome).toMatchObject({status:'ready',artifact:{spec:original}});
  });

  it('оставляет исходный запрос в ошибке при потере пояска или подмене материала',async()=>{
    const digest=await makePermit();
    const wrongFront={...original,modules:[{...original.modules[0],
      frontMilling:{...original.modules[0].frontMilling!,count:2}}]};
    const wrongBoard={...original,modules:[{...original.modules[0],boardMaterial:'board-white'}]};
    for (const [spec,criterion] of [[wrongFront,'пояска'],[wrongBoard,'МДФ']] as const) {
      const {outcome,checkpoint}=await processOriginal(digest,spec,{receipt:'validated'});
      expect(outcome).toMatchObject({status:'failed',failure:{code:'RELEASE_VERIFICATION_FAILED',stage:'review'}});
      expect(outcome).not.toHaveProperty('artifact');
      expect(outcome).toHaveProperty('error',expect.stringContaining(criterion));
      expect(checkpoint).not.toHaveBeenCalled();
    }
  });

  it('отказывает при неверном разрешении, подмене исходного байта или отсутствии готовой модели',async()=>{
    const wrongPermit=await makePermit({generation:5});
    const denied=(await processOriginal(wrongPermit,original,{receipt:'validated'})).outcome;
    expect(denied).toMatchObject({status:'failed',error:expect.stringContaining('Разрешение')});
    const digest=await makePermit();
    const substituted=[images[0],{...images[1],data:Buffer.from('altered').toString('base64')}];
    expect((await processOriginal(digest,original,{attachments:substituted,receipt:'validated'})).outcome).toMatchObject({
      status:'failed',error:expect.stringContaining('вложение №2'),
    });
    expect((await processOriginal(digest,original,{answer:true})).outcome).toMatchObject({
      status:'failed',error:expect.stringContaining('собранная модель'),
    });
    expect((await processOriginal(undefined,original)).outcome).toMatchObject({status:'ready'});
  });

  it('заново распознаёт исходник и не публикует без квитанции текущего повтора',async()=>{
    const digest=await makePermit();
    const {outcome,plan,checkpoint}=await processOriginal(digest,original,{oldPlan:true});
    expect(plan).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({sessionId:`${turnId}-3`}));
    expect(plan.mock.calls[0][0].resume).toBeUndefined();
    expect(outcome).toMatchObject({status:'failed',failure:{code:'RELEASE_VERIFICATION_FAILED',stage:'review'}});
    expect(outcome).toHaveProperty('error',expect.stringContaining('GLM'));
    expect(outcome).not.toHaveProperty('artifact');
    expect(checkpoint).not.toHaveBeenCalled();
  });
});
