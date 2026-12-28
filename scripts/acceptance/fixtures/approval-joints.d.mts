import type { JointJob } from '../../../packages/web-model/src/approval-b3d-joint-job.js';
import type { NativeNode } from '../../../packages/web-model/src/native-artifact.js';

export function makeJointFixture(options?: {
  secondaryStart?: 'face' | 'edge';
  mesh?: boolean;
  edit?: (model: NativeNode, catalog: NativeNode) => void;
}): Buffer;
export function jointJob(reference: Buffer, candidate?: Buffer): JointJob;
