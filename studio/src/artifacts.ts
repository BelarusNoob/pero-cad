import type { CameraAction } from './types';

export type Point3 = [number, number, number];
export type Artifact = {
  title: string;
  bounds: { min: Point3; max: Point3 };
  parts: {
    id: string;
    name: string;
    material: string;
    materialId?: string;
    surface?: 'wood' | 'metal';
    color: string;
    min: Point3;
    max: Point3;
  }[];
  slides: { partIds: string[]; offset: Point3 }[];
  issues: string[];
  glb: string;
  b3d: string;
  sha256: string;
};

export type ArtifactViewProps = {
  artifact: Artifact;
  opened: boolean;
  selected: string | null;
  onSelect: (id: string | null) => void;
  grid: boolean;
  xray: boolean;
  dimensions: boolean;
  dark: boolean;
  camera: { mode: CameraAction; seq: number };
};
