import {encodeTree,fileView,readTree,type Tags} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {nativeChild,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {framePoint,multiplyRotation} from '../../packages/web-model/src/frames.js';
import type {Frame} from '../../packages/web-model/src/spec.js';
import type {JointKit,JointRecord} from '../library/joint-catalog.js';
import {epsilon,inverse,jointFrame,minus,readJointLayout,StudioJointError,vector,
  type StudioJointPlacement} from './joint-native-layout.js';
import {verifyJointBores,type ExpectedOwner} from './joint-native-audit.js';

export {StudioJointError,type StudioJointPlacement};
type Input={base:Buffer;kit:JointKit;placements:readonly StudioJointPlacement[]};

function writer(tags:Tags){
  function node(name:string,tag:number,value?:string|number,children:NativeNode[]=[]){
    const result={name,value,children};
    tags.set(result,tag);
    return result;
  }
  const group=(name:string,...children:NativeNode[])=>node(name,0,undefined,children);
  const number=(name:string,v:number)=>node(name,5,v);
  function entry(ref:number,r:JointRecord){
    // Номера исходного заказа и пользовательские свойства не копируются.
    const holes=r.Holes.map(h=>group('Hole',
      ...(['X','Y','Z','DirX','DirY','DirZ','Radius','Depth'] as const).map(key=>number(key,h[key])),
      node('DrillMode',3,h.DrillMode)));
    return group('F'+ref,node('Name',6,r.Name),node('FastID',4,ref),
      node('DatumMode',3,r.DatumMode),node('ParamType',3,r.ParamType),number('ParamOffset',r.ParamOffset),
      ...(['MinX','MinY','MinZ','MaxX','MaxY','MaxZ'] as const).map(key=>number(key,r[key])),
      group('Holes',...holes),node('RotHoleIndex',4,r.RotHoleIndex),node('RotEdgeIndex',4,r.RotEdgeIndex));
  }
  function owner(uid:number,fastId:number,label:string,frame:Frame){
    const keys=['X','Y','Z','Rx','Ry','Rz','Rw'];
    return group('Obj',node('Type',4,3001),node('Name',6,label),node('ID',4,uid),
      group('Trans',...[...frame.origin,...frame.rotation].map((v,i)=>number(keys[i],v))),
      group('Params'),node('FastID',4,fastId),node('SalonType',3,0));
  }
  return {entry,owner};
}

// Повторное чтение с проверкой всех полей, включая анимацию, предыдущую
// фурнитуру, кромки, порядок и типы значений узлов.
function equal(a:NativeNode,b:NativeNode,t:Tags,u:Tags):boolean{
  return a.name===b.name&&t.get(a)===u.get(b)&&a.children.length===b.children.length&&
    (Buffer.isBuffer(a.value)?Buffer.isBuffer(b.value)&&a.value.equals(b.value):Object.is(a.value,b.value))&&
    a.children.every((c,i)=>equal(c,b.children[i],t,u));
}

function install({base,kit,placements}:Input){
  const tree=readTree(fileView(base));
  const model=nativeChild(tree.document,'Model')!;
  const catalog=nativeChild(tree.document,'FurnList')!;
  const layout=readJointLayout(model,catalog);
  const {entry,owner}=writer(tree.tags);
  const ids=new Map<string,number>(),expected=new Map<number,ExpectedOwner>();
  const targets=new Map<number,string[]>();
  const refs=new Map(kit.catalog.map(r=>[r.id,r.record]));
  const schemes=new Map(kit.schemes.map(r=>[r.id,r.scheme]));
  let last=layout.max;
  function allocate(){
    if(++last>0x7fff_ffff)throw Error();
    return last;
  }
  if(!placements.length)throw new StudioJointError(0,'Передайте хотя бы одну пару панелей.');
  for(const [index,spec] of placements.entries()){
    try{
      const scheme=schemes.get(spec.scheme);
      if(!scheme)throw new StudioJointError(index,'Выберите существующую схему из каталога соединений.');
      const baseFrame=jointFrame(layout,spec,scheme,index);
      const {length,host,reversed}=baseFrame;
      const previousFrame=reversed?jointFrame(layout,{...spec,cup:spec.anchorCup!},scheme,index):baseFrame;
      const local=inverse(host.world.rotation);
      const group=nativeChild(host.node,'Objs')!;
      let previous=-Infinity;
      for(const mount of scheme.mounts){
        const record=refs.get(mount.catalog);
        if(!record||record.Holes.length!==mount.drills.length)throw Error();
        let fastId=ids.get(mount.catalog);
        if(fastId===undefined){
          fastId=allocate();
          ids.set(mount.catalog,fastId);
          catalog.children.push(entry(fastId,record));
        }
        // При смене стороны затяжки ось вдоль стыка разворачивается.
        // Сохраняем координату каждого владельца. Шканты и винты без
        // поперечной чашки остаются в исходном базисе без поворота.
        const hasCup=mount.drills.some(h=>Math.abs(h.direction[1])>epsilon);
        const {origin,rotation}=hasCup?baseFrame:previousFrame;
        const datum=length*kit.frame.anchors[mount.anchor];
        const along=datum+mount.origin[2];
        if(reversed&&hasCup&&mount.drills.some(h=>Math.abs(h.entry[2]-mount.origin[2])>epsilon||
          Math.abs(h.direction[2])>epsilon))
          throw new StudioJointError(index,'При повороте изменятся оси других сверлений крепления. Выберите другую карту.');
        const offset=reversed&&hasCup?length-along-mount.origin[2]:datum;
        const anchor={origin:framePoint({origin,rotation},[0,0,offset]),rotation};
        // Порядок проверяем по исходному направлению раскладки.
        if(along<=previous+epsilon)throw new StudioJointError(index,'После привязки к краям крепления поменялись местами. Выберите другую схему.');
        previous=along;
        const uid=allocate();
        const pos=framePoint(anchor,mount.origin);
        const frame:Frame={origin:vector(local,minus(pos,host.world.origin)),
          rotation:multiplyRotation(local,multiplyRotation(rotation,mount.rotation))};
        group.children.push(owner(uid,fastId,record.Name,frame));
        const holes=mount.drills.map(h=>{
          const z=offset+h.entry[2],r=h.diameter/2;
          if(z-r<epsilon||z+r>length-epsilon)
            throw new StudioJointError(index,'Отверстие выходит за границу общего стыка. Проверьте длину и отступы.');
          return {entry:framePoint(anchor,h.entry),direction:vector(rotation,h.direction),
            sourceId:h.panel==='A'?spec.face:spec.edge,mode:h.drillMode,depth:h.depth,diameter:h.diameter};
        });
        targets.set(uid,holes.map(h=>h.sourceId));
        expected.set(uid,{index,fastId,holes});
      }
    }catch(error){
      if(error instanceof StudioJointError)throw error;
      throw new StudioJointError(index,'Не удалось разместить выбранную карту на этих деталях. Проверьте контуры и привязки.');
    }
  }
  const b3d=encodeTree(tree);
  const checked=readTree(b3d);
  if(!equal(tree.header,checked.header,tree.tags,checked.tags)||!equal(tree.document,checked.document,tree.tags,checked.tags))
    throw new StudioJointError(0,'После повторного чтения файла изменились свойства сборки.');
  const axes=verifyJointBores(b3d,expected);
  return {b3d,owners:expected.size,axes,targets};
}

/** Получает только проверенный каталог и собственный B3D студии. Не меняет рабочую редакцию. */
export function installStudioJoints(input:Input){
  try{return install(input);}
  catch(error){
    if(error instanceof StudioJointError)throw error;
    throw new StudioJointError(0,'Не удалось прочитать или сохранить сборку. Проверьте исходную редакцию.');
  }
}
