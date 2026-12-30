import {expect,it} from 'vitest';
import {mountedCatalogMesh,catalogEdges10,catalogPathEdges} from '../../packages/web-model/src/b3d-mount-edges.js';

// Заголовок в разных исходных библиотеках учитывает пути по-разному.
// Проверяемые числа отрезков и опорных точек определяются самим телом Edges.
function sample() {
  const block=Buffer.alloc(4+8+24+8+48+4*24);
  block.writeUInt32LE(3);
  block.writeUInt32LE(0,4);
  block.writeUInt32LE(1,8);
  block.writeUInt32LE(2,36);
  block.writeDoubleLE(1,80);
  block.writeUInt32LE(4,88);
  for(let i=0;i<4;i++)block.writeDoubleLE(i,92+24*i);
  return block;
}

it('считает два пути для записи и три отрезка с точкой для проверки, не затрагивая исходник',()=>{
  const data=sample(),original=Buffer.from(data);
  const paths=catalogPathEdges(data);
  expect(paths.readUInt32LE(0)).toBe(2);
  expect(paths.subarray(4)).toEqual(original.subarray(4));
  const out=catalogEdges10(data);
  expect(out.readUInt32LE(0)).toBe(4);
  expect(out.subarray(4)).toEqual(original.subarray(4));
  expect(data).toEqual(original);
  expect(out).not.toBe(data);
});

it('сохраняет чтение ранней записи по точной сумме сегментов и опорных точек',()=>{
  const data=catalogEdges10(sample());
  const entry={name:'F7',children:[{name:'Edges',value:data,children:[]},
    {name:'Color',value:0,children:[]},{name:'RotEdgeIndex',value:2,children:[]},
    {name:'RotHoleIndex',value:1,children:[]},{name:'Holes',children:[{name:'Hole',children:[]}]}]};
  expect(mountedCatalogMesh(entry).children[0].value).toEqual(data);
});

it('не конвертирует обрезанный или некорректный блок рёбер',()=>{
  const block=sample();
  for(const n of [0,2,7,28,54,93,block.length-1])expect(()=>catalogEdges10(block.subarray(0,n))).toThrow();
  for(const [offset,value] of [[0,0xffff_ffff],[4,7],[8,2],[36,9],[88,0],[88,0xffff_ffff]]){
    const changed=Buffer.from(block);
    changed.writeUInt32LE(value,offset);
    expect(()=>catalogEdges10(changed)).toThrow();
    expect(()=>catalogPathEdges(changed)).toThrow();
  }
  expect(()=>catalogEdges10(new Uint8Array(block) as Buffer)).toThrow();
});
