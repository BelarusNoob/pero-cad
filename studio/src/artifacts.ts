import type { CameraAction } from './types.js';

export type Point3 = [number, number, number];
export type Motion = {
  id: string;
  label: string;
  base: 0 | 1;
  kind: 'drawer' | 'door';
  tracks: (
    | { type: 'slide'; partIds: string[]; offset: Point3 }
    | { type: 'hinge'; partIds: string[]; axis: Point3; pivot: Point3; angleDegrees: number }
  )[];
};

export type Artifact = {
  title: string;
  sourceFormat?: 'b3d' | 'skp';
  referenceView?: { direction: Point3; flipDepth: boolean; perspectiveOnly?: true };
  bounds: { min: Point3; max: Point3 };
  panelBounds?: { min: Point3; max: Point3 };
  parts: {
    id: string;
    name: string;
    material: string;
    materialId?: string;
    surface?: 'wood' | 'metal';
    color: string;
    appearanceEstimate?:boolean;
    min: Point3;
    max: Point3;
  }[];
  motions: Motion[];
  issues: string[];
  glb: string;
  b3d: string;
  sha256: string;
};

export type ArtifactViewProps = {
  inspection?: { positions: ReadonlyMap<string,number>; partIds: readonly [string,string] };
  hiddenIds?: ReadonlySet<string>;
  transparentIds?: ReadonlySet<string>;
  measuredIds?: ReadonlySet<string>;
  viewKey?: string;
  artifact: Artifact;
  opened: ReadonlySet<string>;
  selected: string | null;
  onSelect: (id: string | null) => void;
  grid: boolean;
  xray: boolean;
  dimensions: boolean;
  dark: boolean;
  camera: { mode: CameraAction; seq: number };
};
