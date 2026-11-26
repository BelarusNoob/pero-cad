import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { appearanceLimits, fitPhotoCamera } from '../../packages/web-model/src/verify-photo-projection.ts';

const [sourcePath, labelsPath] = process.argv.slice(2);
if (!sourcePath || !labelsPath) throw Error('Usage: node --import tsx scripts/acceptance/freeze-photo-reference.mjs <original-image> <labels.json>');
const [source, labels] = await Promise.all([
  readFile(sourcePath), readFile(labelsPath, 'utf8').then(JSON.parse),
]);
const meta = await sharp(source, { limitInputPixels: 40_000_000 }).metadata();
if (!meta.width || !meta.height || (meta.orientation ?? 1) > 1 || labels.imageSize &&
    (labels.imageSize.width !== meta.width || labels.imageSize.height !== meta.height))
  throw Error('Label coordinates must use the unrotated pixel frame of the source.');
const imageSize = { width: meta.width, height: meta.height };
const fitLandmarkIds = labels.calibration?.map(item => item.id) ?? labels.fitLandmarkIds;
const fitted = labels.camera ? { matrix: labels.camera } : fitPhotoCamera(labels.calibration ?? [], imageSize);
if (!fitted || !fitLandmarkIds?.length || !labels.heldOut?.length || !labels.contours?.length ||
    labels.heldOut.some(item => fitLandmarkIds.includes(item.id)) ||
    labels.fitLongSide === labels.checkLongSide)
  throw Error('The camera or independent check labels are insufficient to certify the photograph.');
console.log(JSON.stringify({
  imageSha256: createHash('sha256').update(source).digest('hex'), imageSize, camera: fitted.matrix,
  fitRmsPx: fitted.rmsPx, fitLandmarkIds, fitLongSide: labels.fitLongSide, checkLongSide: labels.checkLongSide,
  contours: labels.contours, heldOut: labels.heldOut, ignored: labels.ignored, partIds: labels.partIds, exteriorOnly: labels.exteriorOnly,
  limits: appearanceLimits, brief: labels.brief, visibleFeatures: labels.visibleFeatures,
}, null, 2));
