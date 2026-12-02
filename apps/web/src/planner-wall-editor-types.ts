export interface WallPoint { xMm: number; zMm: number }

export interface WallEditor {
  active: boolean;
  graph: {
    vertices: readonly (WallPoint & { id: string })[];
    walls: readonly { id: string; startVertexId: string; endVertexId: string }[];
  };
  heightMm: number;
  wallThicknessMm: number;
  draft?: { start: WallPoint; end: WallPoint };
  replaceWalls?: boolean;
  selectedWallId?: string;
  onPoint(point: WallPoint, toleranceMm: number): void;
  onHover(point: WallPoint | undefined, toleranceMm: number): void;
  onCancel(): void;
  onSetLength(lengthMm: number): void;
}
