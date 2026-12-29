import {createHash} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it} from 'vitest';
import {readOrigins} from '../../studio/library/origins.js';

const key=(sha:string)=>createHash('sha256').update('model:'+sha).digest('hex').slice(0,20);
const [a,b,skp,backup]=['1','2','3','4'].map(x=>x.repeat(64));
const [top,other,shared,component]=['a','b','c','d'].map(x=>x.repeat(24));
const [rootId,firstId,secondId,skpId]=['1','2','3','4'].map(x=>x.repeat(20));
const [pattern,p1,p2,ps]=['a','b','c','d'].map(x=>x.repeat(20));

function fixture() {
  const receive=(sha256:string,ext:string,project:string,status:string)=>({
    sha256,ext,project,product:'Номер изделия',status,stage:'DONE',extra:'Лишняя пометка',
  });
  return {
    receipts:[
      receive(a,'b3d','Заказ А','DONE'),receive(a,'b3d','Заказ Б','DRAFT'),
      receive(b,'b3d','Заказ В','PRODUCTION'),receive(skp,'skp','Заказ А','INSTALLATION'),
      receive(backup,'skb','Заказ А','DONE'),
    ],
    trace:[
      {id:top,origins:[{sha:a,node:'',catalogId:rootId}]},
      {id:other,origins:[{sha:b,node:'',catalogId:null}]},
      {id:shared,origins:[{sha:a,node:'0',catalogId:firstId},{sha:b,node:'1',catalogId:secondId}]},
      {id:component,origins:[{sha:skp,catalogId:skpId},{sha:backup,catalogId:null}]},
    ],
    details:[
      {id:top,panels:[{size:[25,50,18],placed:true}],fittings:[],motion:[]},
      {id:other,motion:[],panels:[{placed:true,size:[25,50,18]}],fittings:[]},
      {id:shared,panels:[],fittings:[{type:3001,axes:[]}],motion:[]},
      {id:component},
    ],
    catalog:[
      {id:rootId,source:key(a),kind:'b3d',scope:'model',pattern},
      {id:firstId,source:key(a),kind:'b3d',scope:'assembly',pattern:p1},
      {id:secondId,source:key(b),kind:'b3d',scope:'assembly',pattern:p2},
      {id:skpId,source:key(skp),kind:'skp',scope:'component',pattern:ps},
    ],
  };
}

async function parse(data=fixture()) {
  const dir=await mkdtemp(join(tmpdir(),'studio-origins-'));
  const paths={receipts:join(dir,'a'),trace:join(dir,'b'),details:join(dir,'c'),catalog:join(dir,'d')};
  try {
    for(const k of ['receipts','trace','details','catalog'] as const){
      const body=k==='catalog'?JSON.stringify({cards:data.catalog}):data[k].map(r=>JSON.stringify(r)).join('\r\n')+'\r\n';
      await writeFile(paths[k],'\uFEFF'+body);
    }
    return await readOrigins(paths);
  } finally {await rm(dir,{recursive:true,force:true});}
}

it('связывает файл с несколькими изделиями без вывода исходных идентификаторов и комментариев',async()=>{
  const models=await parse();
  const get=(sha:string)=>models.find(m=>m.key===key(sha))!;
  expect(models).toHaveLength(4);
  expect(get(a).sources).toHaveLength(2);
  const production=get(a).sources.find(s=>s.priority==='production')!;
  const early=get(a).sources.find(s=>s.priority==='engineering')!;
  expect(production.project).not.toBe(early.project);
  expect(production.product).not.toBe(early.product);
  expect(get(b).sources[0].priority).toBe('production');
  expect(get(skp).sources).toEqual([production]);
  expect(get(skp)).toMatchObject({format:'skp',rootPatterns:[],rootGeometry:[]});
  expect(get(backup).format).toBe('skb');
  const json=JSON.stringify(models);
  expect(json).not.toMatch(/Заказ|Номер изделия|Лишняя пометка/);
  for(const sha of [a,b,skp,backup])expect(json).not.toContain(sha);
});

it('различает связи по шаблону и геометрии, сохраняет все шаблоны объединённой карточки',async()=>{
  const data=fixture();
  const models=await parse(data);
  const first=models.find(m=>m.key===key(a))!;
  const second=models.find(m=>m.key===key(b))!;
  expect(first.rootPatterns).toEqual([pattern]);
  expect(second.rootPatterns).toEqual([]);
  expect(first.rootGeometry).toHaveLength(1);
  expect(first.rootGeometry).toEqual(second.rootGeometry);
  for(const model of [first,second]){
    const linked=model.nodes.find(n=>n.card===shared)!;
    expect(linked.patterns).toEqual([p1,p2]);
    expect(linked.geometry).toHaveLength(1);
    expect(linked.geometry).not.toEqual(first.rootGeometry);
  }
  expect(models.find(m=>m.key===key(skp))!.nodes[0].geometry).toEqual([]);
  data.receipts.reverse();
  data.trace.reverse();
  data.details.reverse();
  expect(await parse(data)).toEqual(models);
  data.details.find(v=>v.id===other)!.panels![0].size[0]+=1;
  expect((await parse(data)).find(m=>m.key===key(b))!.rootGeometry).not.toEqual(first.rootGeometry);
});

it.each([
  (v:ReturnType<typeof fixture>)=>{v.catalog[0].source=key(b);},
  (v:ReturnType<typeof fixture>)=>{v.catalog.pop();},
  (v:ReturnType<typeof fixture>)=>{v.details.pop();},
  (v:ReturnType<typeof fixture>)=>{v.trace[0].origins[0].sha='9'.repeat(64);},
  (v:ReturnType<typeof fixture>)=>{v.receipts[0].ext='skp';},
  (v:ReturnType<typeof fixture>)=>{v.details.push(v.details[1]);},
  (v:ReturnType<typeof fixture>)=>{v.trace[1].origins[0]={sha:b,node:'nested',catalogId:null};},
])('отклоняет ошибочную связь %#, не возвращая частичный список',async change=>{
  const data=fixture();
  change(data);
  await expect(parse(data)).rejects.toThrow('Не удалось проверить связи закрытых источников.');
});
