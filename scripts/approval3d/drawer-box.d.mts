import type { ZodType } from 'zod';
import type { ApprovalScene } from './geometry.mjs';

export interface DrawerBox {
  bottom: 'overlay' | 'insetRear';
  wallMm: number;
  bottomMm: number;
  gapMm: number;
  depthMm: number;
  travelMm: number;
  riseMm: number;
  heightMm?: number;
}

export const drawerBoxSchema: ZodType<DrawerBox>;
export function assertDrawerBoxPanels(scene: ApprovalScene, box: DrawerBox): void;
