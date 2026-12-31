import {reviewFile} from '../agent/geometry.js';
import {auditBoring} from '../kernel/boring-audit.js';
import {panelSheet} from '../kernel/panel-sheet.js';
import {reviewJointAccess} from '../kernel/joint-access.js';
import {readNativePreviewModel,nativeChild,nativeValue,type NativeNode} from '../../packages/web-model/src/native-artifact.js';

function assembly(bytes:Buffer){
  const boring=auditBoring(bytes);
  const sheet=panelSheet(bytes,boring);
  const hasShiftRisk=(node:NativeNode):boolean=>{
    const anim=nativeChild(node,'Anim');
    return (nativeValue(anim,'AnimType')===1&&!nativeChild(anim,'Shift'))||
      !!nativeChild(node,'Objs')?.children.some(hasShiftRisk);
  };
  let implicitRotation:boolean|undefined;
  try{
    implicitRotation=readNativePreviewModel(bytes).model.children.some(hasShiftRisk);
    return {...boring,panelSheet:sheet,implicitRotation,access:boring.owners?reviewJointAccess(bytes):undefined};
  }catch{return {...boring,panelSheet:sheet,implicitRotation};}
}

// Единственный вход — сохранённый B3D, без истории диалога, программы и адресов файлов.
try{
  const chunks:Buffer[]=[];
  let length=0;
  for await(const chunk of process.stdin){
    length+=chunk.length;
    if(length>32*1024*1024)throw Error();
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks);
  const mode=process.argv[2];
  const report=mode==='motion'
    ? (await import('../kernel/mounted-motion.js')).reviewMountedFile(bytes)
    : mode==='boring'?assembly(bytes):reviewFile(bytes);
  process.stdout.write(JSON.stringify(report));
}catch{process.exitCode=1;}
