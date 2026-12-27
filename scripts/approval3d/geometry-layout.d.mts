import type { ApprovalScene } from './geometry.mjs';

export interface ApprovalLayout {
  drawerRows?: number[];
  doorRows?: number[];
  handles?: number;
  openCells?: number;
  openColumns?: number[];
}

export function measureLayout(scene: ApprovalScene): ApprovalLayout;
export function frontRows(scene: ApprovalScene, parts: ApprovalScene['parts']): ApprovalScene['parts'][] | undefined;
