import type { Group } from 'three';
import type { ReviewSurfaceTexture } from './review-materials';
import type { Scene, Vec3 } from './types';

export type ArContext = {
  scene: Scene;
  glbUrl: string;
  preloadedGlb?: ArrayBuffer;
  appearance?: ReadonlyMap<string, ReviewSurfaceTexture>;
};

export type ArScope = { id: string; label: string; partIds: string[] };

export type ArModel = {
  group: Group;
  sizeM: Vec3;
  note?: string;
  dispose: () => void;
};

export type ArPlacementStatus = 'searching' | 'surface-ready' | 'placed' | 'ended';
