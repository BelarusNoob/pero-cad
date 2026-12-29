import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadSnapshot, saveSnapshot } from '../../studio/library/files.js';
import type { SnapshotData } from '../../studio/library/snapshot.js';

const sha=(data:string)=>createHash('sha256').update(data).digest('hex');
const a={ref:sha('first').slice(0,20),hash:sha('picture')};
const b={ref:sha('second').slice(0,20),hash:sha('photo')};
const picture=async ({ref}:{ref:string})=>Buffer.from(ref===b.ref?'photo':'picture');
const folders:string[]=[];
async function folder() {
  const path=await mkdtemp(join(tmpdir(),'studio-library-'));
  folders.push(path);
  return path;
}
afterEach(async()=>{
  for(const path of folders.splice(0))await rm(path,{recursive:true,force:true});
});

function sample(...images:typeof a[]):SnapshotData {
  return {sketches:[{group:sha('card').slice(0,20),modelKeys:[sha('model').slice(0,20)],
    relation:'sameRecordOnly',ambiguous:images.length>1,images}]} as SnapshotData;
}

it('сохраняет только выбранные изображения, выделяя одно место одинаковым байтам',async()=>{
  const root=await folder();
  const another={ref:sha('copy').slice(0,20),hash:a.hash};
  const data=sample(a,b,another);
  const get=vi.fn(picture);
  const id=await saveSnapshot(root,data,get);
  expect(id).toBe(sha(JSON.stringify(data)));
  expect(get).toHaveBeenCalledTimes(2);
  expect(await readdir(root)).toEqual([id]);
  expect((await readdir(join(root,id))).sort()).toEqual(['snapshot.json',a.hash+'.image',b.hash+'.image'].sort());
  const loaded=await loadSnapshot(root,id);
  expect(loaded.data).toEqual(data);
  expect(await loaded.image(another.ref)).toEqual(Buffer.from('picture'));
  expect(await loaded.image(b.ref)).toEqual(Buffer.from('photo'));
});

it('при неверном хеше и сбое источника не публикует часть снимка',async()=>{
  const root=await folder();
  await expect(saveSnapshot(root,sample(a,b),async()=>Buffer.from('picture'))).rejects.toThrow();
  expect(await readdir(root)).toEqual([]);
  await expect(saveSnapshot(root,sample(b),async()=>{throw new Error('hidden-path');})).rejects.not.toThrow(/hidden-path/);
  expect(await readdir(root)).toEqual([]);
});

it('не смешивает закрытые снимки и не доверяет изменённым полям после загрузки',async()=>{
  const root=await folder();
  const one=await saveSnapshot(root,sample(a),picture);
  const two=await saveSnapshot(root,sample(b),picture);
  const loaded=await loadSnapshot(root,one);
  loaded.data.sketches[0].images.push(b);
  await expect(loaded.image(b.ref)).rejects.toThrow();
  await expect(loaded.image('../'+two+'/'+b.hash)).rejects.toThrow();
  await expect(loadSnapshot(root,'../'+one)).rejects.toThrow();
  await expect(loaded.image(a.ref)).resolves.toEqual(Buffer.from('picture'));
});

it('проверяет дубли и имена до чтения файлов',async()=>{
  const root=await folder();
  const get=vi.fn(picture);
  for(const data of [sample(a,a),sample(a,{...b,ref:a.ref}),sample({...a,hash:'../f'}),sample({...a,ref:'../x'})])
    await expect(saveSnapshot(root,data,get)).rejects.toThrow();
  expect(get).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual([]);
});

it('распознаёт повреждения после выдачи ссылки, не подменяет и не восстанавливает байты без разрешения',async()=>{
  const root=await folder();
  const id=await saveSnapshot(root,sample(a),picture);
  const loaded=await loadSnapshot(root,id);
  await writeFile(join(root,id,a.hash+'.image'),'changed');
  await expect(loaded.image(a.ref)).rejects.toThrow();
  await expect(loadSnapshot(root,id)).rejects.toThrow();
  await expect(saveSnapshot(root,sample(a),picture)).rejects.toThrow();
  await writeFile(join(root,id,a.hash+'.image'),'picture');
  await writeFile(join(root,id,'snapshot.json'),JSON.stringify(sample()));
  await expect(loadSnapshot(root,id)).rejects.toThrow();
});

it('обе встречные записи видят один и тот же готовый результат',async()=>{
  const root=await folder();
  const first=sample({...a});
  const saving=saveSnapshot(root,first,picture);
  first.sketches[0].images[0].hash=b.hash;
  const [left,right]=await Promise.all([saving,saveSnapshot(root,sample(a),picture)]);
  expect(left).toBe(right);
  expect(await readdir(root)).toEqual([left]);
  expect((await loadSnapshot(root,right)).data).toEqual(sample(a));
});

it('не принимает перенаправление каталога в другой снимок',async()=>{
  const root=await folder();
  const other=await folder();
  const id=await saveSnapshot(other,sample(a),picture);
  await symlink(join(other,id),join(root,id),process.platform==='win32'?'junction':'dir');
  await expect(loadSnapshot(root,id)).rejects.toThrow();
  await expect(saveSnapshot(root,sample(a),picture)).rejects.toThrow();
  const unready=join(root,sha(JSON.stringify(sample(b))));
  await mkdir(unready,{mode:0o700});
  await expect(saveSnapshot(root,sample(b),picture)).rejects.toThrow();
});
