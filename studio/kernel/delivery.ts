import { createHash } from 'node:crypto';
import type { Snapshot } from '../agent/workspace.js';
import { makeArtifact } from './artifact.js';
import { proveNativeFrame } from './frame-proof.js';
import { reviewGeometry } from './geometry-review.js';
import { nativeFrame } from './native-frame.js';
import type { KernelScene } from './runtime/result.js';

/**
 * При взгляде на фасад со стороны −Z БАЗИС показывает +X влево.
 * В программе, её измерениях и выделениях пользователя +X направлен вправо.
 * Обе проекции одной редакции проверяются независимо через запись и чтение B3D.
 * Для скачивания сохраняем только файл в системе БАЗИСа.
 */
async function pairedArtifacts(scene:KernelScene,exporterPath:string,signal?:AbortSignal) {
  signal?.throwIfAborted();
  const source=structuredClone(scene);
  const web=await makeArtifact(source,exporterPath,signal);
  const native=await makeArtifact(nativeFrame(source),exporterPath,signal);
  signal?.throwIfAborted();
  proveNativeFrame(web,native);
  return {web,native};
}

export async function deliverArtifact(scene:KernelScene,exporterPath:string,signal?:AbortSignal){
  const {web,native}=await pairedArtifacts(scene,exporterPath,signal);
  const geometryReview=reviewGeometry(native.scene,native.glb);
  signal?.throwIfAborted();
  return {
    ...web,b3d:native.b3d,
    geometryReview,
    issues:[...new Set([...web.issues,...native.issues])],
    hashes:{...web.hashes,b3d:native.hashes.b3d},
    nativeOrientation:'front-x-left-v1' as const,
    nativeReadback:native.readback,
  };
}

/** Архив неизменяем. Для ранних снимков выпускаем проверенную копию, не выполняя программу повторно. */
export async function downloadFile(snapshot:Snapshot,exporterPath:string,signal?:AbortSignal):Promise<Buffer>{
  signal?.throwIfAborted();
  const {artifact}=snapshot;
  const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
  if(sha(artifact.b3d)!==artifact.hashes.b3d || sha(artifact.glb)!==artifact.hashes.glb ||
     sha(JSON.stringify(artifact.scene))!==artifact.hashes.scene)
    throw new Error('Файл редакции был изменён после проверки.');
  if('nativeOrientation' in artifact){
    if(artifact.nativeOrientation!=='front-x-left-v1')throw new Error('Неизвестная версия координат.');
    return Buffer.from(artifact.b3d);
  }
  const {web:aligned,native}=await pairedArtifacts(snapshot.result.scene,exporterPath,signal);
  if(aligned.hashes.scene!==artifact.hashes.scene || aligned.hashes.glb!==artifact.hashes.glb)
    throw new Error('При повторной проверке изменилась сохранённая модель. Скачивание отменено.');
  return native.b3d;
}
