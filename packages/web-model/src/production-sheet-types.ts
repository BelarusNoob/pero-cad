export type ProductionPanelRow = {
  partId: string;
  number: string;
  name: string;
  moduleId: string;
  groupId?: string;
  materialId: string;
  materialName: string;
  widthMm: number;
  heightMm: number;
  thicknessMm: number;
  areaMm2: number;
  finishedAreaMm2?: number;
  edgeLengthMm: number;
  edgeCutLengthMm?: number;
  holeCount: number;
  millingCount: number;
  bent: boolean;
  warnings: string[];
};

export type ProductionSheetTotals = {
  panelCount: number;
  areaMm2: number;
  finishedAreaMm2?: number;
  edgeLengthMm: number;
  edgeCutLengthMm?: number;
};

export type ProductionMaterialRow = ProductionSheetTotals & {
  materialId: string;
  materialName: string;
};

export type ProductionSheet = {
  status: 'ready' | 'partial' | 'unavailable';
  unavailableReason?: 'preview-only' | 'no-panels';
  panels: ProductionPanelRow[];
  materials: ProductionMaterialRow[];
  totals: ProductionSheetTotals;
  nonPanelCount: number;
  unresolvedB3dFasteners?: number;
};
