import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

export type SketchLink = {
  group: string;
  modelKeys: string[];
  images: {hash: string; ref: string}[];
  ambiguous: boolean;
  relation: 'sameRecordOnly';
};
type Paths = {catalog: string; manifest: string; receipts: string};

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const key = (kind:string, value:string|number) => digest(kind+':'+value).slice(0,20);
const hash=z.string().regex(/^[0-9a-f]{64}$/);
const positive=z.number().int().safe().positive();
const name=z.string().min(1);
const attachment=z.object({
  legacy_id:positive,manifest_key:name,sha256:hash,target_path:name,size:positive,copy_status:name,
});
type Attachment=z.infer<typeof attachment>;
const catalog=z.object({
  legacy_id:positive,identity_needs_review:z.boolean(),
  images:z.array(z.object({attachment_id:name,path:name})),
});
const receipt=z.object({sha256:hash,bytes:positive,ext:name});

function check(value:unknown):asserts value {
  if(!value)throw new Error('Проверьте связи эскизов.');
}
async function text(file:string) {
  return (await readFile(file,'utf8')).replace(/^\uFEFF/u,'');
}
function lines(data:string):unknown[] {
  return data.split(/\r?\n/u).filter(line=>line.trim()).map(line=>JSON.parse(line));
}
async function manifest(path:string) {
  const {attachments}=z.object({attachments:z.array(attachment)}).parse(JSON.parse(await text(path)));
  const byKey=new Map(attachments.map(a=>[a.manifest_key,a]));
  check(byKey.size===attachments.length);
  const byRef=new Map(attachments.map(a=>[key('image',a.manifest_key),a]));
  check(byRef.size===attachments.length);
  return {root:await realpath(dirname(path)),byKey,byRef,attachments};
}

function localPath(path:string) {
  const segments=path.split(/[\\/]/u);
  check(segments.every(p=>p && p!=='.' && p!=='..' && !p.includes(':')));
  return segments.join(sep);
}

async function verifiedImage(root:string,entry:Attachment) {
  const path=localPath(entry.target_path);
  check(entry.copy_status==='verified' && /\.(?:png|jpe?g|webp)$/iu.test(path));
  const file=await realpath(resolve(root,path));
  const rel=relative(root,file);
  check(rel && rel!=='..' && !rel.startsWith('..'+sep) && !isAbsolute(rel));
  const bytes=await readFile(file);
  check(bytes.length===entry.size && digest(bytes)===entry.sha256);
  return bytes;
}

/** Вызывается только на сервере для ссылки из доступного агенту снимка. */
export async function readSketchImage(manifestPath: string, image: SketchLink['images'][number]): Promise<Buffer> {
  try {
    const {root,byRef}=await manifest(manifestPath);
    const entry=byRef.get(image.ref);
    check(entry && entry.sha256===image.hash);
    return await verifiedImage(root,entry);
  } catch {
    throw new Error('Эскиз недоступен или его контрольная сумма изменилась.');
  }
}

/** Совпадение записи подтверждает общее происхождение, точная редакция остаётся неизвестной. */
export async function readSketches(paths: Paths): Promise<SketchLink[]> {
  try {
    const {root,byKey,attachments}=await manifest(paths.manifest);
    const receipts=new Map<string,z.infer<typeof receipt>>();
    for(const input of lines(await text(paths.receipts))) {
      const row=receipt.parse(input);
      const old=receipts.get(row.sha256);
      check(!old || (old.ext===row.ext && old.bytes===row.bytes));
      receipts.set(row.sha256,row);
    }
    const models=new Map<number,Set<string>>();
    for(const entry of attachments) {
      const match=receipts.get(entry.sha256);
      if(!match || !['b3d','skp'].includes(match.ext))continue;
      check(entry.copy_status==='verified' && match.bytes===entry.size &&
        extname(entry.target_path).toLowerCase()==='.'+match.ext);
      const keys=models.get(entry.legacy_id)??new Set<string>();
      keys.add(key('model',entry.sha256));
      models.set(entry.legacy_id,keys);
    }
    const result:SketchLink[]=[];
    const seen=new Set<string>();
    for(const input of lines(await text(paths.catalog))) {
      const card=catalog.parse(input);
      const group=key('record',card.legacy_id);
      check(!seen.has(group));
      seen.add(group);
      const keys=models.get(card.legacy_id);
      if(!keys || !card.images.length)continue;
      const images:SketchLink['images']=[];
      for(const img of card.images) {
        const entry=byKey.get(img.attachment_id);
        check(entry && entry.legacy_id===card.legacy_id && localPath(entry.target_path)===localPath(img.path));
        await verifiedImage(root,entry);
        images.push({ref:key('image',entry.manifest_key),hash:entry.sha256});
      }
      check(new Set(images.map(i=>i.ref)).size===images.length);
      result.push({group,modelKeys:[...keys].sort(),images,relation:'sameRecordOnly',
        ambiguous:card.identity_needs_review || keys.size>1 || images.length>1});
    }
    return result.sort((a,b)=>a.group.localeCompare(b.group));
  } catch {
    throw new Error('Не удалось проверить источник или связи эскизов.');
  }
}
