export interface InteriorCatalogEntry {
  id: string;
  version: string;
  name: string;
  category: string;
  aliases: string[];
  kind: 'object' | 'door' | 'window';
  dimensions: { widthMm: number; heightMm: number; depthMm: number };
  credit: { author: string; license: string; licenseUrl: string; sourceUrl: string };
  sha256: string;
  defaultElevationMm?: number;
}

export type PlannerInteriorAnchor =
  | { kind: 'floor'; xMm: number; zMm: number; elevationMm: number; yawDegrees: number }
  | { kind: 'wall'; wallId: string; offsetMm: number; elevationMm: number }
  | { kind: 'opening'; openingId: string };

export interface PlannerInteriorItem {
  id: string;
  asset: InteriorCatalogEntry;
  anchor: PlannerInteriorAnchor;
}
