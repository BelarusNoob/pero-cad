import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import type { Frame, Vec3 } from './spec.js';

export type Box = { min: Vec3; max: Vec3 };
export type Pose = 'closed' | 'open';
export type Stage = 'fixed' | 'middle' | 'drawer';
export type Group = {
  id: number; type: 1005 | 4001; parent: number | null; role: Stage | 'root'; children: number[];
};
export type Leaf = Frame & { id: number; stage: Stage; side: 'left' | 'right'; role: string } & (
  | { type: 10000; triangles: number; triSha256: string; geometrySha256: string; edgesSha256: string; bounds: Box }
  | { type: 8100; circles: number; contourSha256: string }
  | { type: 3001; fastId: number; entry: Vec3; end: Vec3; diameter: number; depth: number; drillMode: 2;
      target: 'leftSupport' | 'rightSupport' | 'rear' }
);
export type Reference = {
  nominalMm: number; bytes: number; sha256: string; boxDepthMm: number; travelMm: number;
  middleMm: number; innerMm: number; nodes: Leaf[]; triangles: number; minWidthExclusiveMm: number;
  physicalDepthMm: number; objects: number; entries: number;
};
export type Measurement = {
  motionId: string; leftSupportId: string; rightSupportId: string; rearId: string; facadeId: string;
  widthMm: number; depthMm: number; wallHeightMm: number; origin: Vec3;
  workingBottomMm: number; workingTopMm: number; supportThicknessMm: [number, number]; proposedClipOffsetZMm: number;
};

// Только для серверного вызова после проверки индекса, паспорта, геометрии сцены и сборки корпуса.
export interface RunnerAssemblyInput {
  base: Buffer;
  envelope?: import('./approval-b3d-assembly-envelope.js').JointEnvelope;
  scene: ApprovalScene;
  sample: Buffer;
  measurements: readonly Measurement[];
  ref: Reference;
  manifest: {
    profile: '23.15'; groups: Group[]; references: Reference[];
    frame: { referenceWidthMm: number; baseOffsetYMm: number };
    application: {
      clipAdjustmentZMm: number; adjustOnlyIds: number[]; gapMm: number; wallMm: number; riseMm: number;
      bottomMm: number; facadeOffsetZMm: number; facadeThicknessMm: number; supportThicknessMm: number[];
    };
    mapping: {
      leftSupport: number[]; rightSupport: number[]; rear: number[]; clips: number[];
      rearHooks: number[]; contoursNotHoles: number[];
    };
  };
}
