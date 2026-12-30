import {encodeTree,fileView,readTree,requireAssembly as ensure,type Tags}
  from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {horizontalTextureAngle,studioGrainFields} from '../../packages/web-model/src/b3d-linear-import.js';
import {badNative,nativeChild,nativeProperties,nativeValue,type NativeNode}
  from '../../packages/web-model/src/native-artifact.js';

function assign(node:NativeNode,grain:'u'|'v',tags:Tags) {
  const existing=studioGrainFields(node,tags);
  const thick=nativeChild(node,'Thick'),contour=nativeChild(node,'Contour');
  ensure(thick && tags.get(thick)===5 && contour && tags.get(contour)===7 &&
    new Set(node.children.map(c=>c.name)).size===node.children.length);
  const start=node.children.indexOf(thick)+1;
  ensure(node.children[start+existing.length]===contour &&
    existing.every((name,i)=>node.children[start+i].name===name));
  function number(name:string,tag:number,value:number):NativeNode {
    const field={name,value,children:[]};
    tags.set(field,tag);
    return field;
  }
  const fields=grain==='u'?[number('TexDir',3,1),number('TexAngle',5,horizontalTextureAngle)]:[number('TexDir',3,2)];
  node.children.splice(start,existing.length,...fields);
}

/** После экспорта Rust изменяются только явно выбранные плоские панели.
 * У исходной детали и её копии может быть разный идентификатор. */
export function setNativeGrain(bytes:Buffer,grains:ReadonlyMap<string,'u'|'v'>):Buffer {
  if (!grains.size) return bytes;
  const tree=readTree(fileView(bytes));
  const found=new Set<string>();
  function visit(node:NativeNode) {
    const props=nativeProperties(node);
    const panelId=props.get('PERO_PANEL_ID'),origin=props.get('PERO_ORIGIN_PART_ID');
    let selected=false;
    for (const id of new Set([panelId,origin])) {
      if (id===undefined || !grains.has(id)) continue;
      if (selected || found.has(id)) badNative('неоднозначное назначение рисунка для «'+id+'».');
      if (!id || !panelId || props.has('PERO_SOLID_ID') || nativeValue(node,'Type')!==4002 ||
          nativeChild(node,'Bent') || nativeChild(node,'BentContour') ||
          (id===origin && !/^[a-zA-Z0-9._~:/-]{1,200}$/u.test(id))) {
        badNative('для направления рисунка требуется плоская панель «'+id+'».');
      }
      const grain=grains.get(id);
      ensure(grain==='u'||grain==='v');
      assign(node,grain,tree.tags);
      selected=true;
      found.add(id);
    }
    nativeChild(node,'Objs')?.children.forEach(visit);
  }
  nativeChild(tree.document,'Model')!.children.forEach(visit);
  for (const id of grains.keys()) if (!found.has(id)) badNative('не найдена панель «'+id+'» для назначения рисунка.');

  const result=encodeTree(tree);
  const read=readTree(result);
  // Включая коды полей и порядок записей, которые не различает обычное сравнение значений.
  function verify(expected:NativeNode,actual:NativeNode) {
    ensure(expected.name===actual.name && tree.tags.get(expected)===read.tags.get(actual) &&
      expected.children.length===actual.children.length && (Buffer.isBuffer(expected.value)
        ? Buffer.isBuffer(actual.value) && expected.value.equals(actual.value) : Object.is(expected.value,actual.value)));
    expected.children.forEach((child,i)=>verify(child,actual.children[i]));
  }
  verify(tree.header,read.header);
  verify(tree.document,read.document);
  return result;
}
