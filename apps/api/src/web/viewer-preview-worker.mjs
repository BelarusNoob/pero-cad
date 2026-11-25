import { parentPort, workerData } from 'node:worker_threads';
import { makeGlb } from '../../../../packages/web-model/src/glb.ts';
import { verifyGlbParts } from '../../../../packages/web-model/src/verify-glb.ts';
import { archivedPreviewTextures } from './bazis-package.ts';

const { scene, archived } = workerData;
const bytes = Buffer.from(archived.buffer, archived.byteOffset, archived.byteLength);
const glb = makeGlb(scene, archivedPreviewTextures(bytes));
verifyGlbParts(glb, scene);
parentPort.postMessage(glb, [glb.buffer]);
