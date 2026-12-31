import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe,expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {encodeTree,readTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {field} from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import {readCatalogBody} from '../../packages/web-model/src/b3d-catalog-body.js';
import {catalogPathEdges} from '../../packages/web-model/src/b3d-mount-edges.js';
import {createFastenerCatalog} from '../../packages/web-model/src/b3d-fastener-catalog.js';
import {importB3dWithNativeMeshes,importB3dFileWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {nativeProperties,nativeValue,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {bodySample} from './studio-hardware-body-fixture.js';

function sample(){
  const tree=readTree(bodySample());
  const list=field(tree.document,'FurnList');
  const body=field(list,'F901');
  const root=field(tree.document,'Model').children[0];
  const host=field(root,'Objs').children.find(n=>nativeProperties(n).has('PERO_GROUP_ID'))!;
  const branch=field(host,'Objs').children.find(n=>nativeProperties(n).has('PERO_MOUNT_ID'))!;
  const [part,screw]=field(branch,'Objs').children;
  const meta=field(field(branch,'Params'),'User').children.find(n=>nativeValue(n,'Name')==='PERO_MOUNT_SPEC')!;
  const spec=field(meta,'Value');
  const set=(name:string,tag:number,before:string,value?:number)=>{
    const node:NativeNode={name,value,children:[]};
    tree.tags.set(node,tag);
    body.children.splice(body.children.indexOf(field(body,before)),0,node);
  };
  return {tree,list,body,part,screw,spec,set};
}
type Sample=ReturnType<typeof sample>;
const read=(s:Sample)=>importB3dWithNativeMeshes(encodeTree(s.tree),'Проверка');
const edges=(s:Sample)=>field(s.body,'Edges');
const data=(s:Sample)=>field(s.body,'TriData').value as Buffer;
function saved(s:Sample,n:number,reverse=false){
  const block=edges(s).value as Buffer;
  const point=Buffer.alloc(32);
  point.writeUInt32LE(1,4);
  block.copy(point,8,reverse?12:36,reverse?36:60);
  const buffer=Buffer.concat([block,...Array<Buffer>(n).fill(point)]);
  buffer.writeUInt32LE(2+n);
  edges(s).value=buffer;
}
const budget=()=>({triangles:5,edgeSegments:1,bytes:4096});

describe.skipIf(!hasB3dExporter)('Объёмная позиция 3001 и отдельные владельцы сверлений',()=>{
  it('передаёт в движение только тело, учитывает вырожденную грань в бюджете и не выдаёт её в 3D',()=>{
    const s=sample();
    const {scene,nativeMeshes}=read(s);
    expect(scene.unresolvedB3dFasteners).toBeUndefined();
    expect(nativeMeshes).toHaveLength(1);
    const [mesh]=nativeMeshes;
    expect(mesh.id).toBe('b3d-'+nativeValue(s.part,'ID'));
    expect(mesh.primitives[0].positions).toHaveLength(36);
    expect(mesh.edges).toHaveLength(6);
    expect(scene.motions![0].tracks[0].partIds).toContain(mesh.id);
    expect(scene.motions![0].tracks[0].partIds).not.toContain('b3d-'+nativeValue(s.screw,'ID'));
    const entry=createFastenerCatalog(s.list)(901);
    for(const profile of ['10.13','11.14'] as const){
      const limits=budget();
      const geometry=readCatalogBody(entry,limits,profile);
      expect(geometry.boundsMm).toEqual({min:[-30,-12,0],max:[30,18,9]});
      expect(limits).toEqual({triangles:0,edgeSegments:0,bytes:4096-4*96-24});
    }
    for(const shortage of [{triangles:4},{bytes:1},{edgeSegments:0}]){
      expect(()=>readCatalogBody(entry,{...budget(),...shortage},'10.13')).toThrow();
    }
  });

  it('проверяет обе формы пустой карты после повторного сохранения и смены направления последнего отрезка',()=>{
    const initial=read(sample()).nativeMeshes[0];
    for(const form of ['original','empty','omitted']){
      for(const count of [0,4,8]){
        const s=sample();
        if(form!=='original')s.set('RotHoleIndex',4,'RotEdgeIndex',-1);
        if(form==='empty')s.set('Holes',0,'TriData');
        saved(s,count,count===8);
        const before=encodeTree(s.tree);
        const [mesh]=read(s).nativeMeshes;
        expect(mesh.primitives).toEqual(initial.primitives);
        expect(mesh.edges).toEqual(initial.edges);
        expect(encodeTree(s.tree).equals(before)).toBe(true);
      }
    }
  });

  it('переносит проверенные рёбра без служебного хвоста и не принимает его за исходные пути',()=>{
    const s=sample();
    const original=Buffer.from(edges(s).value as Buffer);
    saved(s,8,true);
    const stored=edges(s).value as Buffer;
    expect(catalogPathEdges(stored,1)).toEqual(original);
    expect(stored.readUInt32LE(0)).toBe(10);
    for(const wrong of [5,9]){
      field(s.body,'RotEdgeIndex').value=wrong;
      expect(()=>read(s)).toThrow();
      expect(()=>catalogPathEdges(stored,wrong)).toThrow();
    }
  });

  it('даёт тот же результат при чтении потока с диска и буфера',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'mount-body-'));
    try{
      const s=sample();
      saved(s,8,true);
      const file=join(dir,'case.b3d');
      await writeFile(file,encodeTree(s.tree));
      const actual=await importB3dFileWithNativeMeshes(file,join(dir,'scratch'),'Проверка');
      expect(actual).toEqual(read(s));
    }finally{await rm(dir,{recursive:true,force:true});}
  });

  it('исключает пустые, плоские и повреждённые записи, повтор UID и подмену опорной точки',()=>{
    const bad:((s:Sample)=>void)[]=[
      s=>{s.body.children=s.body.children.filter(n=>!['TriData','Edges','RotTriIndex'].includes(n.name));},
      s=>{data(s).writeFloatLE(NaN,141);},
      s=>{for(let k=0;k<5;k++)data(s).fill(0,141+112*k,141+112*k+36);},
      s=>{for(let k=0;k<5;k++)for(let v=0;v<3;v++)data(s).writeFloatLE(0,141+k*112+12*v+8);},
      s=>{field(s.body,'MaxX').value=5;},
      s=>{field(s.part,'ID').value=nativeValue(s.screw,'ID');},
      s=>{field(s.part,'FastID').value=nativeValue(s.screw,'FastID');},
      s=>{s.spec.value=String(s.spec.value).replace('3001,901,0,1','3001,901,1,1');},
      s=>{s.set('RotHoleIndex',3,'RotEdgeIndex',0);},
      s=>{s.set('Holes',0,'TriData');},
      s=>{s.set('RotHoleIndex',4,'RotEdgeIndex',-1);s.set('Holes',0,'TriData');
        field(s.body,'Holes').children.push(field(s.list.children[0],'Holes').children[0]);},
      s=>{field(s.body,'RotTriIndex').value=0;},
      s=>{field(s.body,'RotEdgeIndex').value=0;},
      s=>{saved(s,3);},
      s=>{saved(s,4);(edges(s).value as Buffer).writeDoubleLE(5,68);},
      s=>{saved(s,4);(edges(s).value as Buffer).writeUInt32LE(5);},
      s=>{saved(s,4);(edges(s).value as Buffer).writeUInt32LE(7);},
    ];
    for(const modify of bad){
      const s=sample();modify(s);
      expect(()=>read(s),String(modify)).toThrow();
    }
  });
});
