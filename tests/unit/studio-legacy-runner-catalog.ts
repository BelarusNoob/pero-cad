import {lstat,readdir} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkDirectory,verifiedFile} from '../../apps/api/src/web/catalog-files.js';
import {runnerIndex,runnerManifest,runnerTemplate,verify,type RunnerManifest,type RunnerReference}
  from '../../apps/api/src/web/approval3d-runner-manifest.js';
import {checkRunnerReference} from '../../apps/api/src/web/approval3d-runner-reference.js';
import type {RunnerTemplate} from '../../apps/api/src/web/approval3d-runner-types.js';
import {readRunnerSample} from '../../packages/web-model/src/approval-b3d-runner-sample.js';

export type RunnerCard=Omit<RunnerTemplate,'clipAdjustmentZMm'> & {
  facadeInsetMm:number;clipAdjustmentZMm?:number;hardwareId?:string;
  notes?:readonly string[];travelStagesMm?:readonly number[];
};
export type RunnerCatalog={
  templates:readonly RunnerCard[];recheck:()=>Promise<void>;
  hardware?:import('../../studio/library/hardware-catalog.js').HardwareCatalog;
};
type Pair={sample:Buffer;ref:RunnerReference;manifest:RunnerManifest};

// В контекст проектировщика идёт только карточка. Даже сериализация всего каталога
// не должна раскрывать путь, содержимое файлов, внутренние оси или таблицу крепежа.
const pairs=new WeakMap<RunnerCatalog,Map<string,Pair>>();
const webRoots=['../../apps/frontend/dist','../../apps/web/dist'].map(dir=>fileURLToPath(new URL(dir,import.meta.url)));
const unavailable=()=>Error('Не удалось проверить закрытый каталог направляющих.');

export async function loadRunnerCatalog(root:string,indexSha256:string):Promise<RunnerCatalog>{
  try{
    verify(isAbsolute(root) && root===root.trim() && dirname(resolve(root))!==resolve(root) &&
      !/^[\\/]{2}|[\x00-\x1f]|[\\/]\.{1,2}(?:[\\/]|$)/u.test(root));
    if(process.platform==='win32')
      verify(/^[a-z]:[\\/]/iu.test(root)&&!/[:*?"<>|]|[ .](?:[\\/]|$)/u.test(root.slice(2)));
    verify(/^[a-f0-9]{64}$/u.test(indexSha256));
    const dir=resolve(root);
    async function checkRoot(){
      await checkDirectory(dir,webRoots);
      if(process.platform!=='win32')verify(((await lstat(dir)).mode & 0o077)===0);
    }
    await checkRoot();
    const files=new Map<string,Awaited<ReturnType<typeof verifiedFile>>>();
    async function read(name:string,digest:string,limit:number){
      const file=await verifiedFile(join(dir,name),digest,limit);
      files.set(name,file);
      return file.bytes;
    }
    const index=runnerIndex(await read('index.json',indexSha256,4096));
    const manifest=runnerManifest(await read('manifest.json',index.manifestSha256,128*1024));
    const {minimumIntegerFacadeMm,minimumIntegerWorkingOpeningMm}=manifest.bounds;
    const templates:RunnerCard[]=[];
    const samples=new Map<string,Pair>();
    for(const ref of manifest.references){
      const card=runnerTemplate(index,manifest,ref);
      const sample=await read(ref.file,ref.sha256,ref.bytes);
      verify(sample.length===ref.bytes && !samples.has(card.article));
      checkRunnerReference(sample,manifest,ref);
      readRunnerSample({sample,manifest,ref});
      const facadeInsetMm=(minimumIntegerFacadeMm-minimumIntegerWorkingOpeningMm)/2;
      templates.push(Object.freeze({...card,facadeInsetMm,box:Object.freeze(card.box),
        supportThicknessMm:Object.freeze([...card.supportThicknessMm])}));
      samples.set(card.article,{sample,manifest,ref});
    }
    async function recheck(){
      try{
        await checkRoot();
        const names=await readdir(dir);
        verify(names.length===files.size && names.every(name=>files.has(name)));
        for(const file of files.values())await file.recheck();
      }catch{throw unavailable();}
    }
    await recheck();
    const catalog=Object.freeze({templates:Object.freeze(templates.sort((a,b)=>a.nominalMm-b.nominalMm)),recheck});
    pairs.set(catalog,samples);
    return catalog;
  }catch{throw unavailable();}
}

// Только для серверной примерки. Повторный вызов не использует изменения в выданных копиях.
export async function readRunnerPair(catalog:RunnerCatalog,article:string){
  const pair=pairs.get(catalog)?.get(article);
  if(!pair)throw unavailable();
  await catalog.recheck();
  return {sample:Buffer.from(pair.sample),manifest:structuredClone(pair.manifest),ref:structuredClone(pair.ref)};
}
