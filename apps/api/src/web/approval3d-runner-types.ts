import type { DrawerBox } from '../../../../scripts/approval3d/drawer-box.mjs';
import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';

export type RunnerSource = { scene: ApprovalScene; spec: unknown; recipe?: unknown };

interface RunnerProfile {
  maker: string;
  article: string;
  nominalMm: number;
  physicalDepthMm: number;
  box: DrawerBox;
}

// Внутренние границы и условия только из проверенной записи закрытой библиотеки.
export interface RunnerTemplate extends RunnerProfile {
  minWidthExclusiveMm: number;
  supportThicknessMm: readonly number[];
  facadeThicknessMm: number;
  facadeOffsetZMm: number;
  clipAdjustmentZMm: number;
  baseOffsetYMm: number;
  meshMinY: number;
  meshMaxY: number;
  meshMinZ: number;
  reservedAboveWallMm: number;
}

export interface RunnerGap {
  depthMm: number;
  widthMm: number;
  wallHeightMm: number;
}

export interface RunnerOption extends RunnerProfile {
  status: 'fits' | 'change' | 'blocked';
  issues: string[];
  measured: number;
  minimumGap?: RunnerGap;
}

export interface RunnerMeasurement extends RunnerGap {
  motionId: string;
  leftSupportId: string;
  rightSupportId: string;
  rearId: string;
  facadeId: string;
  origin: [number, number, number];
  workingBottomMm: number;
  workingTopMm: number;
  supportThicknessMm: [number, number];
  // Гипотеза для клипс и осей в заднюю стенку, без переноса деталей.
  proposedClipOffsetZMm: number;
}
