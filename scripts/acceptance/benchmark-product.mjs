// Синтетические контрольные задания. Запускается только явно, с действующей подпиской Go.
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import sharp from 'sharp';
import {b3dExport} from '../../apps/api/src/web/export.ts';
import {cadModels,cadInvoker,parseCadProfile} from '../../packages/web-model/src/cad-profile.ts';
import {callModel} from '../../packages/web-model/src/go.ts';
import {withProviderReceipts} from '../../packages/web-model/src/provider-receipt.ts';
import {designProduct} from '../../packages/web-model/src/product-design.ts';
import {reviewProduct} from '../../packages/web-model/src/product-review.ts';
import {makeGlb} from '../../packages/web-model/src/glb.ts';
import {verifyGlbParts} from '../../packages/web-model/src/verify-glb.ts';
import {checkBenchmark,rankProfiles,compareElevation} from '../../packages/web-model/src/product-benchmark.ts';

const directory=process.argv[2];
if(!directory||!process.env.OPENCODE_GO_API_KEY||!process.env.BAZIS_B3D_EXPORTER) throw Error('Нужны каталог, подписка Go и B3D-экспортёр.');
const hash=data=>createHash('sha256').update(data).digest('hex');
const exportFile=b3dExport(process.env.BAZIS_B3D_EXPORTER);
const cases=[
  {id:'open',instruction:'Собери один открытый стеллаж 680 × 860 × 330 мм (Ш × В × Г), габариты включают накладную заднюю стенку ХДФ 3 мм. Без цоколя, дверей и перегородок. Число полок определи по эскизу. ЛДСП дуб 18 мм. Прочие стандартные решения разрешаю.',
    ink:'<rect x="123" y="185" width="374" height="10"/><rect x="123" y="350" width="374" height="10"/>',
    target:{shelfCentres:[(524-355)/496,(524-190)/496]},
    expected:{size:[680,860,330],doors:0,drawers:0,shelves:2,thickness:18}},
  {id:'doors',instruction:'Шкаф 610 × 760 × 420 мм (Ш × В × Г). Глубина вместе с фасадами и задней стенкой. Число и расположение распашных дверей определите по эскизу. ЛДСП дуб 16 мм, фасады МДФ 18 мм, задняя стенка ХДФ 3 мм. Одна общая полка. Без цоколя, ручек и перегородок. Остальные стандартные решения разрешаю.',
    ink:'<rect x="118" y="36" width="191" height="480" fill="#c6d6c6"/><rect x="312" y="36" width="191" height="480" fill="#c6d6c6"/>',
    target:{frontCentres:[.25,.75]},expected:{size:[610,760,420],doors:2,drawers:0,shelves:1,thickness:16}},
];
const usage=async()=>{
  const r=await fetch('https://opencode.ai/inference/go/v1/usage',{headers:{authorization:'Bearer '+process.env.OPENCODE_GO_API_KEY},redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw Error('Не удалось проверить доступный остаток подписки.');
  const used=(await r.json()).usage;
  const values=['rolling','weekly','monthly'].map(period=>used?.[period]?.percent);
  if(!values.every(n=>Number.isFinite(n)&&n>=0&&n<85))throw Error('Сравнение приостановлено для сохранения резерва подписки.');
  return values;
};
const catalog=(await (await fetch('https://opencode.ai/inference/go/v1/models',{redirect:'error'})).json()).data;
await mkdir(directory,{recursive:true});
const passport={cases,versions:catalog.filter(m=>Object.hasOwn(cadModels,m.id)).map(m=>[m.id,m.canonical_id,m.last_updated,m.limit]).sort(),
  node:process.version,exporter:hash(await readFile(process.env.BAZIS_B3D_EXPORTER)),sources:{}};
for(const file of ['package-lock.json','scripts/acceptance/benchmark-product.mjs','apps/api/src/web/export.ts',
  'packages/web-model/skills/furniture-engineer/SKILL.md',
  ...(await readdir('packages/web-model/src',{recursive:true})).filter(f=>f.endsWith('.ts')).sort().map(f=>join('packages/web-model/src',f))])
  passport.sources[file]=hash(await readFile(file));
const runId=hash(JSON.stringify(passport));
const stamp=join(directory,'run.json');
try{await writeFile(stamp,JSON.stringify(passport,null,2),{flag:'wx'});}
catch(error){
  if(error.code!=='EEXIST'||hash(JSON.stringify(JSON.parse(await readFile(stamp,'utf8'))))!==runId)
    throw Error('Условия сравнения изменились. Требуется отдельный каталог.');
}
const rows=[];
async function evaluate(model,effort,item) {
  const profile=parseCadProfile({model,effort});
  const image=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="620" height="550"><rect width="100%" height="100%" fill="white"/><g stroke="#292929" stroke-width="2" fill="#b3a583"><rect x="112" y="28" width="396" height="496"/><rect x="123" y="40" width="374" height="472" fill="#eee7d9"/>'+item.ink+'</g></svg>')).png().toBuffer();
  const inputHash=hash(Buffer.concat([Buffer.from(item.instruction),image]));
  const prefix=join(directory,model+'-'+effort+'-'+item.id);
  const existing=await readFile(prefix+'.json','utf8').catch(error=>{if(error.code!=='ENOENT')throw error});
  if(existing){
    const row=JSON.parse(existing);
    if(row.runId!==runId||row.inputHash!==inputHash||row.profile!==model+'/'+effort||row.caseId!==item.id)
      throw Error('Изменилось задание');
    for (const ext of ['b3d','glb']) if(row[ext]&&row[ext]!==hash(await readFile(prefix+'.'+ext))) throw Error('Изменился исходник.');
    return row;
  }
  const quotaBefore=await usage();
  const receipts=[];
  const record=async receipt=>{if(receipt.status!=='running')receipts.push(receipt)};
  const invoke=cadInvoker(callModel,profile);
  const references=[{png:image,page:1,labels:[]}],signal=new AbortController().signal;
  const start=Date.now();
  const row={runId,inputHash,profile:model+'/'+effort,caseId:item.id,geometry:false,reference:false,edits:0,ms:0,tokens:0,quotaBefore};
  try{
    await withProviderReceipts(record,async()=>{
      let previous={turns:[]},differences;
      for(let correction=0;correction<=2;correction++){
        const result=await designProduct({instruction:item.instruction,references,previous,signal,differences},invoke);
        if(result.kind==='clarify'){row.error='clarify';return;}
        const glb=makeGlb(result.scene);
        verifyGlbParts(glb,result.scene);
        const review=await reviewProduct({scene:result.scene,glb,instruction:item.instruction,references,signal},invoke);
        if(review.verdict==='different'&&correction<2&&JSON.stringify(review.differences)!==JSON.stringify(differences)){
          previous={...result.product,turns:[]};differences=review.differences;row.edits++;continue;
        }
        const file=await exportFile(result.scene);
        row.missing=checkBenchmark(result.scene,item.expected);
        row.geometry=!row.missing.length && !result.product.checks.blocking.length;
        row.selfReview=review.verdict;
        row.reference=compareElevation(result.scene,item.target);
        row.b3d=hash(file);row.glb=hash(glb);
        await writeFile(prefix+'.b3d',file);
        await writeFile(prefix+'.glb',glb);
        return;
      }
    });
  }catch(e){
    if(['PROVIDER_RATE_LIMIT','PROVIDER_AUTH','NEEDS_CONFIGURATION'].includes(e.code))throw e;
    row.error=e.code??e.name;
  }
  row.ms=Date.now()-start;
  row.calls=receipts.length;
  row.edits+=receipts.filter(r=>r.status==='failed'&&r.errorCode==='MODEL_INVALID').length;
  row.prompt=receipts.reduce((n,r)=>n+(r.usage?.promptTokens??0),0);
  row.output=receipts.reduce((n,r)=>n+(r.usage?.completionTokens??0),0);
  row.tokens=row.prompt+row.output;
  row.usageComplete=receipts.length>0&&receipts.every(r=>r.usage?.promptTokens!==undefined&&r.usage?.completionTokens!==undefined);
  await writeFile(prefix+'.json',JSON.stringify(row,null,2),{flag:'wx'});
  console.log(row.profile,item.id,row.geometry,row.reference,row.ms,row.error??row.missing);
  return row;
}
const queue=[];
for(const effort of ['high','low','max'])for(const model of Object.keys(cadModels)){
  const entry=catalog.find(c=>c.id===model);
  if(!entry?.modalities?.input?.includes('image/png')||!entry.capabilities.reasoning?.effort.includes(effort))
    throw Error('Профиль отсутствует в текущем каталоге Go: '+model+' '+effort);
  queue.push({model,effort});
}
async function worker() {
  while(queue.length) {
    const {model,effort}=queue.shift();
    for(const item of cases)rows.push(await evaluate(model,effort,item));
  }
}
await Promise.all([worker(),worker()]);
await writeFile(join(directory,'results.json'),JSON.stringify({rows,usageAfter:await usage(),ranking:rankProfiles(rows,cases.map(c=>c.id))},null,2));
