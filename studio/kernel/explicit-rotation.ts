import {encodeTree,fileView,readTree,requireAssembly as ensure,type Tags} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {ApprovalImportTags} from '../../packages/web-model/src/b3d-approval-import.js';
import {readLinearAnimations} from '../../packages/web-model/src/b3d-linear-import.js';
import {RunnerBranches} from '../../packages/web-model/src/b3d-runner-import.js';
import {nativeChild,nativeProperties,nativeValue,readNativeApprovalModel,type NativeNode} from '../../packages/web-model/src/native-artifact.js';

function same(before:NativeNode,after:NativeNode,expected:Tags,actual:Tags){
  ensure(before.name===after.name&&expected.get(before)===actual.get(after)&&
    (Buffer.isBuffer(before.value)?Buffer.isBuffer(after.value)&&before.value.equals(after.value):Object.is(before.value,after.value))&&
    before.children.length===after.children.length);
  before.children.forEach((c,i)=>same(c,after.children[i],expected,actual));
}

/** БАЗИС 10 при отсутствии Shift может сместить дверь на толщину полотна.
 * Только для экспортированной сборки студии с подтверждённой структурой. */
export function explicitRotation(bytes:Buffer):Buffer{
  const tags=new ApprovalImportTags();
  const sections:NativeNode[]=[];
  const {model,furnitureList}=readNativeApprovalModel(fileView(bytes),n=>sections.push(n),true,tags,true);
  const missing:NativeNode[]=[];
  function collect(n:NativeNode){
    const anim=nativeChild(n,'Anim');
    if(anim&&nativeValue(anim,'AnimType')===1&&!nativeChild(anim,'Shift')){
      ensure(nativeValue(n,'Type')===1005&&nativeProperties(n).has('PERO_GROUP_ID'));
      missing.push(anim);
    }
    nativeChild(n,'Objs')?.children.forEach(collect);
  }
  model.children.forEach(collect);
  // Сверяем все группы, даже когда явный Shift уже записан. Чужая сборка
  // не распознаётся по одному полю, имеющийся ненулевой сдвиг не затираем.
  if(tags.animations)ensure(readLinearAnimations(model,tags,new RunnerBranches(furnitureList))>0);
  if(!missing.length)return Buffer.from(bytes);
  for(const anim of missing){
    const shift:NativeNode={name:'Shift',value:0,children:[]};
    tags.set(shift,5);
    anim.children.push(shift);
  }
  const [header,document]=sections;
  const result=encodeTree({header,document,tags});
  const read=readTree(result);
  same(header,read.header,tags,read.tags);
  same(document,read.document,tags,read.tags);
  return result;
}
