import {encodeTree,fileView,readTree,requireAssembly as ensure} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {readEdgeColors} from '../../packages/web-model/src/b3d-edge-colors.js';
import {nativeChild,nativeValue,nativeProperties,readNativeArtifact,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import type {KernelScene} from './runtime/result.js';

export function storeEdgeColors(raw:Buffer,scene:KernelScene){
  const wanted=new Map(scene.panels.filter(p=>p.edges.length).map(p=>[p.id,p]));
  if(!wanted.size)return raw;
  const colors=new Map(scene.materials.map(m=>[m.id,m]));
  const tree=readTree(fileView(raw));
  const checked=new Map<string,Map<number,string>>();
  function node(name:string,tag:number,value?:string,children:NativeNode[]=[]):NativeNode{
    const field={name,value,children};
    tree.tags.set(field,tag);
    return field;
  }
  function visit(item:NativeNode){
    if(nativeValue(item,'Type')===4002){
      const props=nativeProperties(item);
      const id=props.get('PERO_PANEL_ID');
      const panel=id&&wanted.get(id);
      if(!panel||!id)return;
      const user=nativeChild(nativeChild(item,'Params'),'User');
      const bands=nativeChild(item,'Butts')?.children;
      ensure(user&&bands&&bands.length===panel.edges.length&&!props.has('PERO_EDGE_COLORS'));
      // Названия кромок с разными цветами отсекаются при сверке задания.
      // Порядок рёбер берём после нативного преобразования, включая отражение.
      const source=new Map(panel.edges.map(edge=>{
        const material=colors.get(edge.materialId)!;
        return [material.name,material.color] as const;
      }));
      const encoded=bands.map(b=>{
        const name=nativeValue(b,'Mat');
        ensure(typeof name==='string'&&source.has(name));
        return [nativeValue(b,'Elem'),name,source.get(name)];
      });
      user.children.push(node('Var',0,undefined,[node('Name',6,'PERO_EDGE_COLORS'),node('Value',6,JSON.stringify(encoded))]));
      const recorded=readEdgeColors(item,nativeProperties(item));
      ensure(recorded);
      checked.set(id,recorded);
      wanted.delete(id);
      return;
    }
    for(const nested of nativeChild(item,'Objs')?.children??[])visit(nested);
  }
  for(const group of nativeChild(tree.document,'Model')!.children)visit(group);
  ensure(!wanted.size);
  const bytes=encodeTree(tree);
  const actual=readNativeArtifact(bytes);
  for(const [id,before] of checked){
    const part=actual.get(id);
    const after=part&&readEdgeColors(part.node,part.properties);
    ensure(after&&after.size===before.size);
    for(const [index,color] of before)ensure(after.get(index)===color);
  }
  return bytes;
}
