import {createHash} from 'node:crypto';
import {expect,it} from 'vitest';
import {indexImages,indexVectors} from '../../studio/library/vectors.js';
import type {SnapshotData} from '../../studio/library/snapshot.js';

function setup(values=[3,4,-3,-4,-4,3]){
  const bytes=Buffer.alloc(values.length*4+1).subarray(1);
  values.forEach((v,i)=>bytes.writeFloatLE(v,i*4));
  const positions:Record<string,number>={'N:a:2':2,'M:a':0,'D:0':1,'N:b:3':0};
  const data={snapshot:'current',positions,model:'text',dimension:2,
    hash:createHash('sha256').update(bytes).digest('hex')};
  const approved=new Set(Object.keys(positions));
  return {bytes,data,approved};
}

const hashes={img1:'a'.repeat(64),img2:'b'.repeat(64)};
const snapshot:SnapshotData={
  version:1,records:[],sources:[],codebook:[],dict:{},
  sketches:[{group:'reference',modelKeys:['desk'],ambiguous:false,relation:'sameRecordOnly',
    images:[{ref:'img1',hash:hashes.img1},{ref:'img2',hash:hashes.img2}]}],
};

it('вычисляет косинус по строкам float32 LE и возвращает каждую ссылку одинакового описания',()=>{
  const {bytes,data,approved}=setup();
  const search=indexVectors('current',data,bytes,approved);
  const hits=search({model:'text',embedding:[6,8]});
  expect(hits.size).toBe(4);
  expect(hits.get('M:a')).toBeCloseTo(1,14);
  expect(hits.get('N:b:3')).toBe(hits.get('M:a'));
  expect(hits.get('N:a:2')).toBeCloseTo(0,14);
  expect(hits.get('D:0')).toBeCloseTo(-1,14);
  hits.clear();
  bytes.fill(0);
  data.model='other';
  data.positions['M:a']=1;
  approved.clear();
  expect(search({model:'text',embedding:[0,1]}).get('M:a')).toBeCloseTo(.8,14);
});

it('не смешивает снимки и не допускает чужие или недостающие записи, незадействованные строки и повреждённый архив',()=>{
  const {bytes,data,approved}=setup();
  const read=(changes:Partial<typeof data>,allowed=approved)=>indexVectors('current',{...data,...changes},bytes,allowed);
  expect(()=>read({snapshot:'stale'})).toThrow(/индекс/i);
  expect(()=>read({hash:'bad'})).toThrow(/индекс/i);
  expect(()=>read({model:' '})).toThrow(/индекс/i);
  expect(()=>read({dimension:0})).toThrow(/индекс/i);
  expect(()=>read({dimension:1.5})).toThrow(/индекс/i);
  expect(()=>read({dimension:3})).toThrow(/индекс/i);
  expect(()=>read({},new Set(['M:a','N:b:3','N:a:2','other']))).toThrow(/индекс/i);
  expect(()=>read({},new Set([...approved,'extra']))).toThrow(/индекс/i);
  expect(()=>read({positions:{...data.positions,'N:a:2':0}})).toThrow(/индекс/i);
  for(const p of [-1,0.5,NaN,3])expect(()=>read({positions:{...data.positions,'N:a:2':p}})).toThrow(/индекс/i);
  bytes[0]^=1;
  expect(()=>read({})).toThrow(/индекс/i);
});

it('сохраняет направление крайних ненулевых float32 и не умножает вес при повторе ссылки',()=>{
  const {data,bytes,approved}=setup([2**-149,0,-3.4e38,0,0,2**-149]);
  const lookup=indexVectors('current',data,bytes,approved);
  const hits=lookup({model:'text',embedding:[Number.MIN_VALUE,0]});
  expect(hits.get('M:a')).toBeCloseTo(1,14);
  expect(hits.get('N:b:3')).toBeCloseTo(1,14);
  expect(hits.get('D:0')).toBeCloseTo(-1,14);
  expect(lookup({model:'text',embedding:[0,Number.MAX_VALUE]}).get('N:a:2')).toBeCloseTo(1,14);
});

it('выдаёт только эскизы из текущего снимка, выдерживает разные масштабы и изолирует входные массивы',()=>{
  const vectors={model:'visual',hashes,embeddings:{img2:[0,-1e-250],img1:[3e250,4e250]}};
  const search=indexImages(snapshot,vectors);
  vectors.embeddings.img1.fill(0);
  vectors.model='other';
  const hits=search({model:'visual',embedding:[0,1e280]});
  expect(hits.size).toBe(2);
  expect(hits.get('I:img1')).toBeCloseTo(.8,14);
  expect(hits.get('I:img2')).toBeCloseTo(-1,14);
});

it('не принимает вектор для прежнего файла с тем же идентификатором изображения',()=>{
  const changed=structuredClone(snapshot);
  changed.sketches[0].images[0].hash='c'.repeat(64);
  const vectors={model:'visual',hashes,embeddings:{img1:[1],img2:[2]}};
  expect(()=>indexImages(changed,vectors)).toThrow(/индекс/i);
  expect(()=>indexImages(snapshot,{...vectors,hashes:{img1:hashes.img2,img2:hashes.img1}})).toThrow(/индекс/i);
});

it('требует полную таблицу контрольных сумм без лишних ссылок',()=>{
  const vectors={model:'visual',embeddings:{img1:[1],img2:[2]}};
  expect(()=>indexImages(snapshot,{...vectors,hashes:{img1:hashes.img1}})).toThrow(/индекс/i);
  expect(()=>indexImages(snapshot,{...vectors,hashes:{...hashes,extra:hashes.img2}})).toThrow(/индекс/i);
});

it('не принимает неполную или смешанную выдачу изображений',()=>{
  const invalid:Record<string,number[]>[]=[{img1:[1]}, {img1:[1],other:[1]}, {img1:[1],img2:[1,2]}, {img1:[1],img2:[1],other:[1]}];
  for(const embeddings of invalid)
    expect(()=>indexImages(snapshot,{model:'visual',hashes,embeddings})).toThrow(/индекс/i);
});

it('отклоняет нулевые векторы, пропуски и бесконечности как в индексе, так и в запросе',()=>{
  const {data,bytes,approved}=setup();
  const texts=indexVectors('current',data,bytes,approved);
  const images=indexImages(snapshot,{model:'visual',hashes,embeddings:{img1:[1,0],img2:[1,0]}});
  for(const bad of [[NaN,1],[Infinity,0],[0,0],[1,undefined] as number[]]){
    const raw=setup([...bad,1,1,1,1]);
    expect(()=>indexVectors('current',raw.data,raw.bytes,raw.approved)).toThrow(/индекс/i);
    expect(()=>indexImages(snapshot,{model:'visual',hashes,embeddings:{img1:bad,img2:[1,0]}})).toThrow(/индекс/i);
    expect(()=>texts({model:'text',embedding:bad})).toThrow(/вектор/i);
    expect(()=>images({model:'visual',embedding:bad})).toThrow(/вектор/i);
  }
  expect(()=>texts({model:'visual',embedding:[1,0]})).toThrow(/вектор/i);
  expect(()=>images({model:'text',embedding:[1,0]})).toThrow(/вектор/i);
  expect(()=>texts({model:'text',embedding:[1]})).toThrow(/вектор/i);
  expect(()=>images({model:'visual',embedding:[]})).toThrow(/вектор/i);
});
