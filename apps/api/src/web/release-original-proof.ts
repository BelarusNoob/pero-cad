import { AssertionError } from 'node:assert';
import { createHash } from 'node:crypto';
import { verifyB3dParts } from '../../../../packages/web-model/src/verify-b3d.js';
import { verifyGlbParts } from '../../../../packages/web-model/src/verify-glb.js';
import { loadReleaseVerification } from './release-retry.js';
import type { Artifact, Job, ReviewAttachment, Scene } from './types.js';

type OriginalJob = Pick<Job, 'id' | 'project_id'> & {request: Extract<Job['request'], {kind:'chat'}>};
type Product = Pick<Artifact, 'scene' | 'glb' | 'b3d'>;
type VisibleResult = {
  pass:boolean; silhouetteIoU?:number; boundaryFraction?:number;
  heldOut?: {boundaryFraction?:number}[]; drawingStrokes?: {boundaryFraction?:number}[];
};

class ReleaseOriginalProofError extends Error {
  readonly code = 'RELEASE_VERIFICATION_FAILED';
}

function releaseError(detail:string) {
  return new ReleaseOriginalProofError('Редакция не сохранена. ' + detail);
}

function sourceImageHash(fixture:unknown) {
  if (fixture && typeof fixture==='object' && 'sourceSha256' in fixture &&
      typeof fixture.sourceSha256==='string' && /^[0-9a-f]{64}$/u.test(fixture.sourceSha256))
    return fixture.sourceSha256;
  throw releaseError('Контрольный кадр не указан корректно. Обратитесь в поддержку.');
}

function verifyOriginalImages(job:OriginalJob, images:readonly ReviewAttachment[], sourceHashes:readonly string[],
  visibleHash?:string) {
  const originals = images.filter(image=>image.sourceTurnId===job.id)
    .sort((left,right)=>left.sourceImageNumber-right.sourceImageNumber);
  if (!originals.length || originals.length!==sourceHashes.length ||
      originals.some((image,index)=>image.source!=='current'||image.sourceImageNumber!==index+1))
    throw releaseError('Состав исходных вложений не совпадает с проверяемым запросом. Обратитесь в поддержку.');
  let visibleSource:Buffer|undefined;
  for (const [index,image] of originals.entries()) {
    const bytes = Buffer.from(image.data,'base64');
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (hash!==sourceHashes[index])
      throw releaseError(`Исходное вложение №${index+1} не совпадает с проверяемым запросом. Обратитесь в поддержку.`);
    if (hash===visibleHash) visibleSource = bytes;
  }
  if (visibleHash && !visibleSource)
    throw releaseError('Контрольный кадр отсутствует среди исходных вложений этого сообщения.');
  return visibleSource;
}

function visibleMismatch(proof:VisibleResult) {
  const percent = (fraction:number)=> (fraction*100).toFixed(2).replace('.',',')+'%';
  const limits = [proof.boundaryFraction, ...(proof.heldOut??[]).map(mark=>mark.boundaryFraction),
    ...(proof.drawingStrokes??[]).map(mark=>mark.boundaryFraction)]
    .filter((value):value is number=>typeof value==='number'&&Number.isFinite(value));
  const measurements = [
    Number.isFinite(proof.silhouetteIoU) && `совпадение контура ${percent(proof.silhouetteIoU!)}`,
    limits.length > 0 && `максимальное расхождение границ ${percent(Math.max(...limits))}`,
  ].filter(Boolean);
  return 'Готовая геометрия разошлась с исходным видом' + (measurements.length ? ' ('+measurements.join(', ')+').' : '.');
}

/** The permit is checked anew for the exact artifacts this lease would store. */
export async function verifyReleaseOriginal(job:OriginalJob, digest:string, product:Product,
  images:readonly ReviewAttachment[]) {
  const permit = await loadReleaseVerification(job,digest).catch(()=>{
    throw releaseError('Разрешение для этого повтора не подтверждено. Обратитесь в поддержку.');
  });
  const fixture = permit.visibleProof;
  const visibleSource = verifyOriginalImages(job,images,permit.sourceHashes,
    fixture === undefined ? undefined : sourceImageHash(fixture));

  const reference = await import(new URL('../../../../scripts/acceptance/reference-evidence.mjs', import.meta.url).href)
    .catch(()=>{ throw releaseError('Модуль проверки конструкции недоступен. Обратитесь в поддержку.'); }) as {
      verifyReferenceEvidence: (scene:Scene, expected:unknown)=>unknown;
    };
  try {
    reference.verifyReferenceEvidence(product.scene,permit.expected);
  } catch (error) {
    // An assertion may show a multiline diff. Keep only the name of the failed criterion.
    const criterion = error instanceof AssertionError ? error.message.split(/[\r\n]/u,1)[0].slice(0,180).trim() : undefined;
    throw releaseError('Готовая конструкция не прошла независимую проверку.' + (criterion ? ' '+criterion : ''));
  }

  try {
    if (visibleSource) {
      const visible = await import(new URL('../../../../scripts/acceptance/visible-feature-proof.mjs', import.meta.url).href) as {
        verifyVisibleFeatureProof: (input: {scene:Scene; glb:Buffer; native:Buffer; source:Buffer; fixture:unknown;
          accepted?:unknown})=>Promise<VisibleResult>;
      };
      const proof = await visible.verifyVisibleFeatureProof({scene:product.scene,glb:product.glb,native:product.b3d,
        source:visibleSource,fixture,accepted:permit.signedDimensions});
      if (proof.pass !== true) throw releaseError(visibleMismatch(proof));
    } else {
      verifyB3dParts(product.b3d,product.scene);
      verifyGlbParts(product.glb,product.scene);
    }
  } catch (error) {
    if (error instanceof ReleaseOriginalProofError) throw error;
    throw releaseError('Не удалось подтвердить геометрию в готовых B3D и GLB по исходному запросу.');
  }
}
