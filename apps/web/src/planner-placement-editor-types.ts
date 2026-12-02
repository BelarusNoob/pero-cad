import type { WallPoint } from './planner-wall-editor-types';
import type { PlannerInteriorAnchor } from '../../../packages/web-model/src/interior-catalog-types';

export const plannerCatalogDragType = 'application/x-pero-planner-catalog';

export interface PlacementTarget {
  kind: 'block' | 'door' | 'window' | 'interior' | 'catalog';
  id: string;
  anchor?: WallPoint;
}

export interface PlacementHint {
  target: PlacementTarget;
  outline?: readonly WallPoint[];
  bottomMm?: number;
  topMm?: number;
  valid: boolean;
  reason?: string;
  wallId?: string;
  offsetMm?: number;
  interiorAnchor?: PlannerInteriorAnchor;
}

export interface PlacementEditor {
  byPartId: ReadonlyMap<string, PlacementTarget>;
  draftAt?(point: WallPoint, toleranceMm: number): PlacementTarget | undefined;
  catalog?: PlacementTarget;
  pending: readonly PlacementHint[];
  resolve(target: PlacementTarget, desiredAnchor: WallPoint, toleranceMm: number): PlacementHint;
  commit(hint: PlacementHint): void;
  cancel?(): void;
}
