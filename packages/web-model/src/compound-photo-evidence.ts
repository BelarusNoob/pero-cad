import type { CompoundAssemblyInput } from './compound-geometry.js';
import type { DeskUnderframeProof } from './compound-desk-underframe.js';
import type { CompoundWrittenGroup } from './compound-group-dimensions.js';
import type { FastImageSize } from './fast-perception.js';
import type { CompoundCaseworkDimension, CompoundDeskDimension, CompoundPanelDimension, CompoundPhotoAnchor,
  CompoundPhotoNode, CompoundSupportDimension } from './compound-photo-perception.js';
import type { Vec2 } from './spec.js';
import type { CameraMatrix } from './verify-photo-projection.js';

type ImageAnchor = CompoundPhotoAnchor & { from: Vec2; to: Vec2 };

export type CompoundPhotoEvidence = {
  image: number;
  imageSize: FastImageSize;
  camera: CameraMatrix;
  regions: { nodeId: string; kind: CompoundPhotoNode['kind']; loops: Vec2[][];
    facadeKinds?: NonNullable<CompoundPhotoNode['facades']>[number]['kind'][]; groundPoints?: Vec2[] }[];
  anchor: ImageAnchor;
  anchors: (ImageAnchor & { worldAxis: 0 | 1 | 2 })[];
  assumptions: string[];
  panelDimensions?: CompoundPanelDimension[];
  caseworkDimensions?: CompoundCaseworkDimension[];
  supportDimensions?: CompoundSupportDimension[];
  deskDimensions?: CompoundDeskDimension[];
  assemblyDimensions?: (CompoundCaseworkDimension & { nodeIds: string[] })[];
  writtenGroups?: CompoundWrittenGroup[];
  frontalCasework?: true;
  estimatedCabinetDepths?: string[];
  underframe?: DeskUnderframeProof;
  underframeProposed?: boolean;
};

export type CompoundPhotoCalibration = { input: CompoundAssemblyInput; evidence: CompoundPhotoEvidence };
