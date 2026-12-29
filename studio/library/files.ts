import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { SnapshotData } from './snapshot.js';

type ImageKey={hash:string;ref:string};
type Snapshot={data:SnapshotData;image:(ref:string)=>Promise<Buffer>};
const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const digest=(s:unknown):s is string=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const imageName=(hash:string)=>hash+'.image';
const metadata='snapshot.json';

function check(value:unknown):asserts value {
  if(!value)throw new Error('Проверка снимка не пройдена.');
}

function images(data:SnapshotData) {
  check(Array.isArray(data.sketches));
  const refs=new Map<string,string>();
  const files=new Map<string,string>();
  for(const sketch of data.sketches) {
    check(Array.isArray(sketch.images));
    for(const {ref,hash} of sketch.images) {
      check(typeof ref==='string' && /^[a-f0-9]{20}$/.test(ref) && !refs.has(ref) && digest(hash));
      refs.set(ref,hash);
      // Одни байты могут относиться к разным вложениям, но одна ссылка имеет ровно один источник.
      if(!files.has(hash))files.set(hash,ref);
    }
  }
  return {refs,files};
}

async function directory(path:string) {
  const stat=await lstat(path);
  check(stat.isDirectory() && (process.platform==='win32' || (stat.mode & 0o077)===0));
}

async function readVerified(path:string,hash:string) {
  const stat=await lstat(path);
  check(stat.isFile() && stat.nlink===1);
  const file=await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const bytes=await file.readFile();
    check(sha(bytes)===hash);
    return bytes;
  } finally {await file.close();}
}

async function write(path:string,bytes:Buffer) {
  const file=await open(path,'wx',0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {await file.close();}
}

async function syncDirectory(path:string) {
  if(process.platform==='win32')return;
  const dir=await open(path,'r');
  try {await dir.sync();} finally {await dir.close();}
}

async function exists(path:string) {
  try {await lstat(path);return true;}
  catch(error) {
    if((error as NodeJS.ErrnoException).code==='ENOENT')return false;
    throw error;
  }
}

/** Публикует только целый каталог. В Windows доступ ограничивается ACL родительской папки. */
export async function saveSnapshot(root:string,data:SnapshotData,getImage:(request:ImageKey)=>Promise<Buffer>):Promise<string> {
  try {
    check(isAbsolute(root));
    // Берём копию до первого await. Адрес включает хеши всех переданных изображений.
    const bytes=Buffer.from(JSON.stringify(data));
    const {files}=images(JSON.parse(bytes.toString('utf8')));
    const id=sha(bytes), target=join(root,id);
    await mkdir(root,{recursive:true,mode:0o700});
    await directory(root);
    if(await exists(target)) {
      await loadSnapshot(root,id);
      return id;
    }
    const temp=await mkdtemp(join(root,'.pending-'));
    check(dirname(resolve(temp))===resolve(root));
    let published=false;
    try {
      await write(join(temp,metadata),bytes);
      for(const [hash,ref] of files) {
        const original=await getImage({ref,hash});
        check(Buffer.isBuffer(original));
        const image=Buffer.from(original);
        check(sha(image)===hash);
        await write(join(temp,imageName(hash)),image);
      }
      await syncDirectory(temp);
      try {
        await rename(temp,target);
        published=true;
      } catch {
        // Конкурирующая запись могла завершиться первой. Принимаем только проверенный снимок.
        await loadSnapshot(root,id);
      }
      await syncDirectory(root);
      return id;
    } finally {
      if(!published)await rm(temp,{recursive:true,force:true});
    }
  } catch {
    throw new Error('Не удалось сохранить снимок библиотеки.');
  }
}

/** Независимый от исходной базы читатель. Область видимости ограничена указанным снимком. */
export async function loadSnapshot(root:string,id:string):Promise<Snapshot> {
  try {
    check(isAbsolute(root) && digest(id));
    const path=join(root,id);
    await directory(root);
    await directory(path);
    const bytes=await readVerified(join(path,metadata),id);
    const data:SnapshotData=JSON.parse(bytes.toString('utf8'));
    const {refs,files}=images(data);
    check((await readdir(path)).length===files.size+1);
    for(const hash of files.keys())await readVerified(join(path,imageName(hash)),hash);
    return {data,async image(ref:string) {
      try {
        const hash=refs.get(ref);
        check(hash);
        await directory(root);
        await directory(path);
        return await readVerified(join(path,imageName(hash)),hash);
      } catch {
        throw new Error('Изображение недоступно в этом снимке.');
      }
    }};
  } catch {
    throw new Error('Снимок библиотеки недоступен или повреждён.');
  }
}
