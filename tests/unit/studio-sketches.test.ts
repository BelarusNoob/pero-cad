import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { readSketches, readSketchImage } from '../../studio/library/sketches.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const folders: string[] = [];
afterEach(async () => {
  for (const dir of folders.splice(0)) await rm(dir, {recursive:true, force:true});
});

async function sample() {
  const dir = await mkdtemp(join(tmpdir(), 'pero-sketch-'));
  folders.push(dir);
  const paths = {catalog:join(dir,'catalog.jsonl'), manifest:join(dir,'manifest.json'), receipts:join(dir,'receipts.jsonl')};
  function file(legacy_id:number, manifest_key:string, target_path:string, body:string) {
    return {legacy_id,manifest_key,target_path,copy_status:'verified',size:Buffer.byteLength(body),sha256:sha(body)};
  }
  const image = file(7,'private-image','image.jpg','picture');
  const model = file(7,'private-model','model.b3d','product');
  const second = file(8,'private-photo','second.png','photo');
  const other = file(8,'private-other','other.skp','second');
  const attachments=[image,model,second,other];
  const receipts = [model,other].map(f=>({sha256:f.sha256,bytes:f.size,ext:f.target_path.split('.')[1]}));
  const rows = [image,second].map(f=>({legacy_id:f.legacy_id,identity_needs_review:false,
    images:[{path:f.target_path,attachment_id:f.manifest_key}], description:'Личное описание'}));
  async function save(){
    const lines=(values:unknown[])=>'\uFEFF'+values.map(v=>JSON.stringify(v)).join('\r\n')+'\r\n';
    await Promise.all([
      writeFile(paths.manifest, JSON.stringify({attachments})),
      writeFile(paths.catalog, lines(rows)),
      writeFile(paths.receipts, lines(receipts)),
    ]);
  }
  await writeFile(join(dir,image.target_path),'picture');
  await writeFile(join(dir,second.target_path),'photo');
  await save();
  return {paths,dir,image,model,second,other,attachments,rows,receipts,save,file};
}

it('связывает карточки только через идентификатор вложения, общую запись и контрольную сумму модели', async()=>{
  const {paths,rows,attachments,save}=await sample();
  const links=await readSketches(paths);
  expect(links).toHaveLength(2);
  const match=links.find(link=>link.modelKeys.includes(sha('model:'+sha('product')).slice(0,20)))!;
  expect(match).toEqual({group:sha('record:7').slice(0,20),modelKeys:[sha('model:'+sha('product')).slice(0,20)],
    images:[{hash:sha('picture'),ref:sha('image:private-image').slice(0,20)}],ambiguous:false,relation:'sameRecordOnly'});
  expect(JSON.stringify(links)).not.toMatch(/Личное|private|image\.jpg|model\.b3d/);
  expect(await readSketchImage(paths.manifest,match.images[0])).toEqual(Buffer.from('picture'));
  rows.reverse();
  attachments.reverse();
  await save();
  expect(await readSketches(paths)).toEqual(links);
});

it('отмечает неоднозначность при нескольких моделях и при требовании сверки карточки',async()=>{
  const {paths,attachments,rows,other,save}=await sample();
  attachments.push({...other,manifest_key:'more',legacy_id:7});
  rows[1].identity_needs_review=true;
  await save();
  const links=await readSketches(paths);
  expect(links.map(l=>l.modelKeys.length).sort()).toEqual([1,2]);
  expect(links.every(l=>l.ambiguous && l.relation==='sameRecordOnly')).toBe(true);
});

it('не выдаёт резервные копии и модели без подтверждения по журналу',async()=>{
  const {paths,attachments,receipts,save}=await sample();
  receipts[0].ext='skb';
  attachments[1].target_path='model.skb';
  receipts.pop();
  await save();
  expect(await readSketches(paths)).toEqual([]);
});

it('отклоняет чужую запись, дублирующийся ключ и несовпадающий размер модели',async()=>{
  const {paths,image,receipts,attachments,save}=await sample();
  image.legacy_id=8;
  await save();
  await expect(readSketches(paths)).rejects.toThrow(/эскиз/i);
  image.legacy_id=7;
  attachments.push({...image});
  await save();
  await expect(readSketches(paths)).rejects.toThrow(/эскиз/i);
  attachments.pop();
  receipts[0].bytes++;
  await save();
  await expect(readSketches(paths)).rejects.toThrow(/эскиз/i);
});

it('пересчитывает хеш картинки при построении и при последующей выдаче',async()=>{
  const {paths,dir,image}=await sample();
  const links=await readSketches(paths);
  const ref=links.flatMap(link=>link.images).find(i=>i.hash===image.sha256)!;
  await expect(readSketchImage(paths.manifest,{...ref,hash:sha('other')})).rejects.toThrow(/эскиз/i);
  await writeFile(join(dir,image.target_path),'altered');
  await expect(readSketchImage(paths.manifest,ref)).rejects.toThrow(/эскиз/i);
  await expect(readSketches(paths)).rejects.toThrow(/эскиз/i);
});

it('не читает модель вместо фото и не раскрывает локальный путь при ошибке',async()=>{
  const {paths,model,image,rows,save}=await sample();
  await expect(readSketchImage(paths.manifest,{ref:sha('image:'+model.manifest_key).slice(0,20),hash:model.sha256})).rejects.toThrow(/эскиз/i);
  image.target_path=rows[0].images[0].path='../private-image.jpg';
  await save();
  await expect(readSketches(paths)).rejects.toThrow(/^((?!private).)*эскиз((?!private).)*$/i);
});
