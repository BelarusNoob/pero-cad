import type { NativeNode } from '../../../packages/web-model/src/native-artifact.js';

export const assemblySample: Readonly<{ ownerUid: 702; faceUid: 400; edgeUid: 401 }>;
export function makeAssemblyFixture(options?: {
  thickness?: 16 | 18;
  secondaryStart?: 'face' | 'edge';
  mesh?: boolean;
  originZ?: number;
  edit?: (model: NativeNode, catalog: NativeNode) => void;
}): Buffer;
