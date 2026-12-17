import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectLibrary } from '../packages/web-model/src/construction-library.js';
import { readConstructionFile } from '../packages/web-model/src/construction-reader.js';
import { z } from 'zod';

const [folder, output, cache] = process.argv.slice(2);
if (!folder || !output || existsSync(output)) throw Error('Укажите корень закрытой описи и новый выходной каталог.');
const receipt = z.object({
  sha256:z.string().regex(/^[a-f0-9]{64}$/), id:z.string().min(1), ext:z.enum(['b3d','skp','skb']),
  project:z.string().min(1), product:z.string().nullable().optional(), status:z.string().nullable().optional(),
});
const receipts = readFileSync(join(folder,'receipts.jsonl'),'utf8').trim().split(/\r?\n/u).map(s=>receipt.parse(JSON.parse(s)));
const digest=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
const unique=new Map(receipts.map(r=>[r.sha256,r.ext]));
const out=resolve(output);
mkdirSync(out,{mode:0o700});
const local=join(out,'local');
const publish=join(out,'catalog');
mkdirSync(local,{mode:0o700});
mkdirSync(publish,{mode:0o700});
const missing:string[]=[];
for (const [sha,ext] of unique) {
  const input=join(folder,'originals',sha+'.'+ext);
  if(digest(readFileSync(input))!==sha)throw Error('Несовпадение SHA-256 исходника.');
  const dest=join(local,sha+'.json');
  if(ext==='b3d'){
    const cached=cache&&join(cache,sha+'.json');
    if(cached && existsSync(cached)){
      const data=JSON.parse(readFileSync(cached,'utf8'));
      if(data.sha256!==sha)throw Error('Несовпадение источника разбора.');
      writeFileSync(dest,JSON.stringify(data),{flag:'wx'});
    }else{
      try{
        const facts=await readConstructionFile(input,join(local,randomUUID()+'.bin'));
        writeFileSync(dest,JSON.stringify({...facts,sha256:sha}),{flag:'wx'});
      }catch(error){
        if(error && typeof error==='object' && 'code' in error)throw error;
        missing.push(sha);
      }
    }
  }else{
    const path=join(folder,'skp',sha+'.inventory.json');
    if(existsSync(path))writeFileSync(dest,readFileSync(path),{flag:'wx'});
    else missing.push(sha);
  }
}
const db=new DatabaseSync(join(out,'constructions.sqlite'));
try {
  const cards=collectLibrary(db,receipts,sha=>{
    const report=join(local,sha+'.json');
    return existsSync(report)?JSON.parse(readFileSync(report,'utf8')):undefined;
  });
  const result=db.prepare('PRAGMA integrity_check').get();
  if(result?.integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get())throw Error('Ошибка проверки SQLite.');
  const body=JSON.stringify({version:1,cards});
  const summary={files:receipts.length,unique:unique.size,missing:missing.length,cards:cards.length,
    models:new Set(cards.map(c=>c.source)).size,assemblies:cards.filter(c=>c.scope==='assembly').length,
    panels:db.prepare('SELECT count(*) AS n FROM panels').get()?.n,sha256:digest(body)};
  writeFileSync(join(local,'missing.json'),JSON.stringify(missing),{flag:'wx'});
  writeFileSync(join(publish,'index.json'),body,{flag:'wx',mode:0o600});
  writeFileSync(join(out,'summary.json'),JSON.stringify(summary,null,2),{flag:'wx'});
  console.log(summary);
} finally {db.close();}
