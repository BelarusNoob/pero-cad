import type { ApprovalScene } from './geometry.mjs';

export interface ApprovalLayout {
  drawerRows?: number[];
  doorRows?: number[];
  handles?: number;
  openCells?: number;
  openColumns?: number[];
}

export interface MeasuredLayout extends ApprovalLayout {
  diameter?: number;
}

export function measureLayout(scene: ApprovalScene): MeasuredLayout;
export function scopedDrawers(scene: ApprovalScene, scope: 'pedestal' | 'desk'): ApprovalScene['parts'];
export function frontRows(scene: ApprovalScene, parts: ApprovalScene['parts']): ApprovalScene['parts'][] | undefined;
