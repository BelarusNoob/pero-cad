import {fileView,readTree,requireAssembly as ensure,type AssemblyTree,type Tags}
  from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {readEdgeColors} from '../../packages/web-model/src/b3d-edge-colors.js';
import {studioGrainFields} from '../../packages/web-model/src/b3d-linear-import.js';
import {nativeChild,nativeProperties,nativeValue,type NativeNode}
  from '../../packages/web-model/src/native-artifact.js';

type Allowed={panel:string;surface:boolean;grain:boolean;edge:boolean;legacyColors?:readonly {name:string;color:string}[]};
const product=['PERO_MATERIAL_MANUFACTURER','PERO_MATERIAL_ARTICLE','PERO_MATERIAL_DECOR'];
const texture=['PERO_TEXTURE_IMAGE','PERO_TEXTURE_ROTATION_DEG','PERO_TEXTURE_SCALE_MM','PERO_TEXTURE_SCALE_MM_Y'];
const edgeColors='PERO_EDGE_COLORS';

// Ищем панели только в дереве деталей. У одноимённых полей справочника,
// вложений и фурнитуры нет прав на изменение.
function panels(tree:AssemblyTree) {
  const found=new Map<string,NativeNode>();
  const models=tree.document.children.filter(n=>n.name==='Model');
  ensure(models.length===1);
  function visit(node:NativeNode) {
    const type=nativeValue(node,'Type');
    if (type===4001 || type===1005) nativeChild(node,'Objs')?.children.forEach(visit);
    if (type!==4002) return;
    const props=nativeProperties(node);
    const key=props.get('PERO_PANEL_ID');
    ensure(node.name==='Obj' && key && !found.has(key) && !props.has('PERO_SOLID_ID'));
    found.set(key,node);
  }
  models[0].children.forEach(visit);
  return found;
}

function text(node:NativeNode,key:string,tags:Tags) {
  const fields=node.children.filter(f=>f.name===key);
  const field=fields[0];
  ensure(fields.length===1 && tags.get(field)===6 && !field.children.length &&
    typeof field.value==='string' && field.value.trim());
  return field;
}

function verifyOldColors(node:NativeNode,props:ReadonlyMap<string,string>,old:Allowed['legacyColors']) {
  const colors=readEdgeColors(node,props);
  ensure(colors && old?.length);
  const byName=new Map<string,string>();
  for (const {name,color} of old) {
    const hex=color.toUpperCase();
    ensure(/^#[0-9A-F]{6}$/u.test(hex) && (!byName.has(name)||byName.get(name)===hex));
    byName.set(name,hex);
  }
  const used=new Set<string>();
  for (const band of nativeChild(node,'Butts')!.children) {
    const name=nativeValue(band,'Mat'),segment=nativeValue(band,'Elem');
    ensure(typeof name==='string' && typeof segment==='number' && byName.has(name) &&
      colors.get(segment)?.toUpperCase()===byName.get(name));
    used.add(name);
  }
  ensure(used.size===byName.size);
}

// В двух отдельных разобранных деревьях закрываем только разрешённые значения.
// Номера, вложенность и неизвестные записи остаются в полном сравнении.
function mask(node:NativeNode,tags:Tags,rule:Allowed,migrate:boolean) {
  ensure(new Set(node.children.map(c=>c.name)).size===node.children.length);
  if (rule.grain) {
    const names=studioGrainFields(node,tags);
    const at=node.children.findIndex(c=>c.name==='Thick')+1;
    ensure(at>0 && node.children[at+names.length]?.name==='Contour' &&
      names.every((name,i)=>node.children[at+i].name===name));
    node.children.splice(at,names.length);
  }
  const props=nativeProperties(node);
  const user=nativeChild(nativeChild(node,'Params'),'User')!;
  const omit=new Set<string>();
  if (rule.surface) {
    text(node,'Mat',tags).value='';
    ensure(props.has('PERO_MATERIAL_ID') && /^#[0-9a-f]{6}$/iu.test(props.get('PERO_MATERIAL_COLOR')??''));
    for (const group of [product,texture]) {
      if (!group.some(key=>props.has(key))) continue;
      ensure(group.every(key=>props.has(key)));
      for (const key of group) omit.add(key);
    }
  }
  if (migrate) verifyOldColors(node,props,rule.legacyColors);
  if (rule.edge || migrate) {
    if (props.has(edgeColors)) {
      ensure(readEdgeColors(node,props) && nativeValue(user.children.at(-1),'Name')===edgeColors);
      omit.add(edgeColors);
    }
    if (rule.edge) {
      for (const band of nativeChild(node,'Butts')?.children??[]) {
        ensure(band.name==='Butt');
        text(band,'Mat',tags).value='';
        text(band,'Sign',tags).value='';
      }
    }
  }
  const removed:string[]=[];
  user.children=user.children.filter(row=>{
    const key=nativeValue(row,'Name');
    if (typeof key!=='string') return true;
    const required=rule.surface && (key==='PERO_MATERIAL_ID'||key==='PERO_MATERIAL_COLOR');
    if (!required && !omit.has(key)) return true;
    ensure(row.name==='Var' && tags.get(row)===0 && row.children.length===2 && row.children[0].name==='Name');
    text(row,'Name',tags);
    text(row,'Value',tags).value='';
    if (required) return true;
    removed.push(key);
    return false;
  });
  ensure(removed.length===omit.size && [...omit].every((key,i)=>key===removed[i]));
}

function compare(a:NativeNode,b:NativeNode,ta:Tags,tb:Tags) {
  ensure(a.name===b.name && ta.get(a)===tb.get(b) && a.children.length===b.children.length &&
    (Buffer.isBuffer(a.value)?Buffer.isBuffer(b.value)&&a.value.equals(b.value):Object.is(a.value,b.value)));
  a.children.forEach((c,i)=>compare(c,b.children[i],ta,tb));
}

export function verifyFinishChange(before:Buffer,after:Buffer,allowed:readonly Allowed[]):void {
  try {
    const a=readTree(fileView(before)),b=readTree(fileView(after));
    const originals=panels(a),updates=panels(b),seen=new Set<string>();
    for (const rule of allowed) {
      const first=originals.get(rule.panel),second=updates.get(rule.panel);
      ensure(first && second && !seen.has(rule.panel) &&
        [rule.surface,rule.grain,rule.edge].every(v=>typeof v==='boolean'));
      seen.add(rule.panel);
      const had=nativeProperties(first).has(edgeColors),has=nativeProperties(second).has(edgeColors);
      ensure(!had||has);
      mask(first,a.tags,rule,false);
      mask(second,b.tags,rule,!rule.edge&&!had&&has);
    }
    compare(a.header,b.header,a.tags,b.tags);
    compare(a.document,b.document,a.tags,b.tags);
  } catch {
    throw new Error('Не удалось подтвердить, что изменилась только выбранная отделка. Проверьте детали и конструкцию изделия.');
  }
}
