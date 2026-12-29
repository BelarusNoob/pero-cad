import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import type { Snapshot } from './workspace.js';

type Scope = {workspaceId: string; itemId: string};
type Data = {history: Message[]; snapshot?: Snapshot};
type Meta = {
  version: 1;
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

// JSON занимает одну строку. Оба бинарных файла следуют за ней без перекодировки.
// Все байты копируются до первого await, пока вызывающий код не изменил состояние.
function encode({history,snapshot}:Data) {
  check(Array.isArray(history));
  const meta:Meta={version:1,history};
  if(!snapshot) return Buffer.from(JSON.stringify(meta)+'\n');
  checkArtifact(snapshot.artifact);
  const {b3d,glb,...rest}=snapshot.artifact;
  meta.snapshot={...snapshot,artifact:{...rest,b3d:b3d.length,glb:glb.length}};
  return Buffer.concat([Buffer.from(JSON.stringify(meta)+'\n'),b3d,glb]);
}

function decode(bytes:Buffer):Data {
  const end=bytes.indexOf(10);
  check(end>0);
  const {version,history,snapshot}=JSON.parse(bytes.toString('utf8',0,end)) as Meta;
  check(version===1 && Array.isArray(history));
  if(!snapshot) {
    check(end+1===bytes.length);
    return {history};
  }
  const {b3d,glb,...rest}=snapshot.artifact;
  check(Number.isSafeInteger(b3d) && b3d>=0 && Number.isSafeInteger(glb) && glb>=0
    && end+1+b3d+glb===bytes.length);
  // Внешний потребитель B3D и GLB не должен получить историю через .buffer.
  const artifact={...rest,b3d:Buffer.alloc(b3d),glb:Buffer.alloc(glb)};
  bytes.copy(artifact.b3d,0,end+1,end+1+b3d);
  bytes.copy(artifact.glb,0,end+1+b3d);
  checkArtifact(artifact);
  return {history,snapshot:{...snapshot,artifact}};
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
