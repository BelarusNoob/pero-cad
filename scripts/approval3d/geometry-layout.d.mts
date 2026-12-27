import type { ApprovalScene } from './geometry.mjs';

export interface ApprovalLayout {
  drawerRows?: number[];
  doorRows?: number[];
  handles?: number;
  openCells?: number;
  openColumns?: number[];
}

export function measureLayout(scene: ApprovalScene): ApprovalLayout;
