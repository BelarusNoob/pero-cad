import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import type { ScreenContext } from './screen-types.js';
import type { Snapshot } from './workspace.js';
import { readInstallation, type InstallationReport } from './installation-report.js';
import {readRunnerSites} from './runner-proof.js';
import type {RunnerSites} from '../kernel/runner-site-report.js';
import type {BearingSite} from '../kernel/bearing-placement.js';
import {validBearings,type BearingReport} from './bearing-report.js';
import type {ThroughMount} from '../kernel/through-fit.js';
import {verifyThroughItem} from './through-mount.js';

type Scope = {workspaceId: string; itemId: string};
// Выдача принадлежит конкретной сверке. Она не попадает в историю модели или в следующую сборку.
export type RunnerTrial={
  revisionId:string;sourceSha:string;callId:string;maker:string;article:string;
  drawerKeys:string[];meshes:number;runnerAxes:number;runnerOwners?:number;notes?:readonly string[];sha256:string;b3d:Buffer;
};
export type RunnerStamp=Pick<RunnerTrial,'callId'|'maker'|'article'|'drawerKeys'|'meshes'|'runnerAxes'|'runnerOwners'|'notes'>&{sha256?:string};
export type JointTrial=Pick<RunnerTrial,'revisionId'|'sourceSha'|'callId'|'sha256'|'b3d'> & {
  joints:{connections:number;owners:number;axes:number};
  runner?:RunnerStamp;
};
export type BaseTrial=RunnerTrial|JointTrial;
type CatalogPart={name:string;count:number;axes:number;mesh:boolean};
export type PivotMount={support:string;edge:'left'|'right';fromTopMm:number;kinematicsProven:false;plateArticle?:string};
export type MountItem={key:string;id:string;panel:string;maker:string;article:string;title:string;axes:number;
  catalogParts?:CatalogPart[];pivot?:PivotMount;bearing?:BearingSite;through?:ThroughMount};
export type HardwareTrial=Pick<RunnerTrial,'revisionId'|'sourceSha'|'callId'|'sha256'|'b3d'> & {
  hardware:{items:MountItem[];axes:number};
  unverifiedPivotPairs?:number;bearings?:BearingReport;
  basis?:Omit<RunnerTrial,'b3d'>|Omit<JointTrial,'b3d'>;
};
export type TrialFile=BaseTrial|HardwareTrial;
type Data = {history: Message[]; snapshot?: Snapshot; trial?:TrialFile; screen?:ScreenContext; installation?:InstallationReport;runnerSites?:RunnerSites};
type Meta = {
  version: 1;
  screen?:ScreenContext;
  installation?:InstallationReport;
  runnerSites?:RunnerSites;
  trial?:(Omit<RunnerTrial,'b3d'>|Omit<JointTrial,'b3d'>|Omit<HardwareTrial,'b3d'>) & {b3d:string};
  history: Message[];
  snapshot?: Omit<Snapshot,'artifact'> & {
    artifact: Omit<Snapshot['artifact'],'b3d'|'glb'> & {b3d:number; glb:number};
  };
};

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
function check(ok: unknown): asserts ok {
  if(!ok) throw new Error('Повреждены данные сессии.');
}
function namespace({workspaceId,itemId}:Scope) {
  check(typeof workspaceId==='string' && workspaceId.trim() && typeof itemId==='string' && itemId.trim());
  return sha(JSON.stringify(['pero-session-v1',workspaceId,itemId]));
}
function reference(scope:string, bytes:Buffer) {
  return createHash('sha256').update(scope).update(bytes).digest('hex');
}

function checkArtifact({b3d,glb,scene,hashes}:Snapshot['artifact']) {
  check(Buffer.isBuffer(b3d) && Buffer.isBuffer(glb) && hashes.b3d===sha(b3d)
    && hashes.glb===sha(glb) && hashes.scene===sha(JSON.stringify(scene)));
}

// Для одного установленного узла, до суммирования по панели. Собственное
// тело без каналов допустимо, если оно имеет проверенную геометрию.
function verifyContents(item:MountItem){
  if(item.pivot!==undefined){
    const p=item.pivot;
    check(p&&typeof p.support==='string'&&p.support.trim().length>0&&p.support!==item.panel&&
      (p.edge==='left'||p.edge==='right')&&Number.isFinite(p.fromTopMm)&&p.fromTopMm>0&&p.kinematicsProven===false&&
      (p.plateArticle===undefined||typeof p.plateArticle==='string'&&p.plateArticle.trim().length>0&&
        p.plateArticle.length<=256&&!/[\p{C}\p{Zl}\p{Zp}]/u.test(p.plateArticle)));
  }
  const parts=item.catalogParts;
  if(parts===undefined)return;
  check(Array.isArray(parts)&&parts.length>0&&parts.length<=5000);
  let count=0,axes=0,body=false;
  for(const p of parts){
    check(p&&typeof p.name==='string'&&p.name.length>0&&p.name.length<=256&&p.name.trim()===p.name&&
      !/[\p{C}\p{Zl}\p{Zp}]/u.test(p.name)&&typeof p.mesh==='boolean'&&
      Number.isSafeInteger(p.count)&&p.count>0&&Number.isSafeInteger(p.axes)&&p.axes>=0&&p.axes<=1024&&
      (p.axes>0||p.mesh));
    if(p.mesh&&!p.axes)body=true;
    count+=p.count;
    axes+=p.count*p.axes;
  }
  check(body&&count<=5000&&axes===item.axes);
}

export function verifyTrial(trial:TrialFile,snapshot:Snapshot|undefined) {
  check(snapshot && trial.revisionId===snapshot.id && trial.sourceSha===snapshot.artifact.hashes.b3d);
  check(Buffer.isBuffer(trial.b3d) && trial.b3d.length>4 && trial.b3d.length<=32*1024*1024 &&
    sha(trial.b3d)===trial.sha256 && trial.sha256!==trial.sourceSha);
  check(trial.callId);
  if('hardware' in trial){
    const {items,axes}=trial.hardware;
    check(items.length>0&&new Set(items.map(i=>i.key)).size===items.length&&
      items.every(i=>i.key&&i.id&&i.panel&&i.maker&&i.article&&i.title&&Number.isSafeInteger(i.axes)&&i.axes>=0)&&
      items.reduce((sum,i)=>sum+i.axes,0)===axes);
    for(const item of items){
      verifyContents(item);
      check(verifyThroughItem(item,snapshot));
    }
    check(validBearings(trial));
    if(trial.unverifiedPivotPairs!==undefined)
      check(Number.isSafeInteger(trial.unverifiedPivotPairs)&&trial.unverifiedPivotPairs>0&&items.filter(i=>i.pivot).length>1);
    const parent=trial.basis;
    if(parent){
      check(parent.callId!==trial.callId&&parent.revisionId===trial.revisionId&&parent.sourceSha===trial.sourceSha&&
        parent.sha256!==trial.sha256&&/^[0-9a-f]{64}$/.test(parent.sha256));
      verifyBase(parent);
    }
    return;
  }
  verifyBase(trial);
}
function verifyBase(trial:NonNullable<HardwareTrial['basis']>){
  check(trial.callId);
  if('joints' in trial){
    const {connections,owners,axes}=trial.joints;
    check([connections,owners,axes].every(n=>Number.isSafeInteger(n)&&n>0)&&axes>=owners&&owners>=connections);
    if(!trial.runner)return;
    check(trial.runner.callId!==trial.callId);
    verifyStamp(trial.runner);
  }else verifyStamp(trial);
}
function verifyStamp(trial:RunnerStamp){
  check(trial.runnerOwners===undefined||Number.isSafeInteger(trial.runnerOwners)&&trial.runnerOwners>=0&&trial.runnerOwners<=trial.runnerAxes);
  check(trial.notes===undefined||Array.isArray(trial.notes)&&trial.notes.every(n=>typeof n==='string'));
  check(trial.callId && trial.maker && trial.article && trial.drawerKeys?.length &&
    new Set(trial.drawerKeys).size===trial.drawerKeys.length &&
    trial.meshes>=0 && Number.isSafeInteger(trial.meshes) && trial.runnerAxes>=0 && Number.isSafeInteger(trial.runnerAxes)&&
    trial.meshes+trial.runnerAxes>0);
}

// Файлы редакции остаются в исходном формате. Старые читатели пропускают
// необязательную примерку в заголовке и могут открыть исходный B3D и GLB.
// Все байты копируются до первого await, пока вызывающий код не изменил состояние.
function encode({history,snapshot,trial,screen,installation,runnerSites}:Data) {
  check(Array.isArray(history));
  const meta:Meta={version:1,history};
  // Кадр существует только у входящего сообщения, отдельно от его фотографий.
  if(screen!==undefined){
    check(screen && !snapshot && !trial && history.length===1 && history[0].role==='user');
    meta.screen=screen;
  }
  if(trial){
    verifyTrial(trial,snapshot);
    meta.trial={...trial,b3d:trial.b3d.toString('base64')};
    const verified=readInstallation(installation,trial.sha256);
    if(verified)meta.installation=verified;
    const sites=readRunnerSites(runnerSites,trial);
    if(sites)meta.runnerSites=sites;
  }
  if(!snapshot) return Buffer.from(JSON.stringify(meta)+'\n');
  checkArtifact(snapshot.artifact);
  const {b3d,glb,...rest}=snapshot.artifact;
  meta.snapshot={...snapshot,artifact:{...rest,b3d:b3d.length,glb:glb.length}};
  return Buffer.concat([Buffer.from(JSON.stringify(meta)+'\n'),b3d,glb]);
}

function decode(bytes:Buffer):Data {
  const end=bytes.indexOf(10);
  check(end>0);
  const {version,history,snapshot,trial,screen,installation,runnerSites}=JSON.parse(bytes.toString('utf8',0,end)) as Meta;
  check(version===1 && Array.isArray(history));
  if(screen!==undefined)check(screen && !snapshot && !trial && history.length===1 && history[0].role==='user');
  if(!snapshot) {
    check(!trial && end+1===bytes.length);
    return screen ? {history,screen} : {history};
  }
  const {b3d,glb,...rest}=snapshot.artifact;
  check(Number.isSafeInteger(b3d) && b3d>=0 && Number.isSafeInteger(glb) && glb>=0
    && end+1+b3d+glb===bytes.length);
  // Внешний потребитель B3D и GLB не должен получить историю через .buffer.
  const artifact={...rest,b3d:Buffer.alloc(b3d),glb:Buffer.alloc(glb)};
  bytes.copy(artifact.b3d,0,end+1,end+1+b3d);
  bytes.copy(artifact.glb,0,end+1+b3d);
  checkArtifact(artifact);
  const data:Data={history,snapshot:{...snapshot,artifact}};
  if(trial){
    const mounted=Buffer.alloc(Buffer.byteLength(trial.b3d,'base64'));
    check(mounted.write(trial.b3d,'base64')===mounted.length);
    data.trial={...trial,b3d:mounted};
    verifyTrial(data.trial,data.snapshot);
    const verified=readInstallation(installation,data.trial.sha256);
    if(verified)data.installation=verified;
    const sites=readRunnerSites(runnerSites,data.trial);
    if(sites)data.runnerSites=sites;
  }
  return data;
}

/** Закрытый каталог сервиса на локальном диске. В Windows права наследуются от его ACL. */
export class SessionArchive {
  constructor(private readonly root:string) {
    if(!isAbsolute(root)) throw new Error('Для архива нужен абсолютный путь.');
  }

  private async directory() {
    const stat=await lstat(this.root);
    check(stat.isDirectory() && (process.platform==='win32' || (stat.mode & 0o077)===0));
  }

  private async read(scope:string,ref:string) {
    check(typeof ref==='string' && /^[a-f0-9]{64}$/.test(ref));
    const path=join(this.root,ref+'.session');
    check((await lstat(path)).isFile());
    const file=await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const bytes=await file.readFile();
      check(reference(scope,bytes)===ref);
      return bytes;
    } finally { await file.close(); }
  }

  async save(scope:Scope,data:Data):Promise<string> {
    try {
      const key=namespace(scope);
      const bytes=encode(data);
      const ref=reference(key,bytes);
      await mkdir(this.root,{recursive:true,mode:0o700});
      await this.directory();
      const temp=join(this.root,randomUUID()+'.tmp');
      const file=await open(temp,'wx',0o600);
      try {
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally { await file.close(); }
        // В отличие от rename, link не заменит прежний файл даже при встречной записи.
        try { await link(temp,join(this.root,ref+'.session')); }
        catch(error) {
          if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
          await this.read(key,ref);
        }
      } finally { await unlink(temp); }
      if(process.platform!=='win32') {
        const dir=await open(this.root,'r');
        try { await dir.sync(); } finally { await dir.close(); }
      }
      return ref;
    } catch { throw new Error('Не удалось сохранить архив сессии.'); }
  }

  async load(scope:Scope,ref:string):Promise<Data> {
    try {
      const key=namespace(scope);
      await this.directory();
      return decode(await this.read(key,ref));
    } catch { throw new Error('Архив сессии недоступен или повреждён.'); }
  }
}
