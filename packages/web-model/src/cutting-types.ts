export type CuttingPart = {
  partId: string;
  number: string;
  name: string;
  materialId: string;
  materialName: string;
  widthMm: number;
  heightMm: number;
  thicknessMm: number;
  grain?: 'u' | 'v';
  /** Для фигурной детали карта даёт прямоугольную заготовку по местному контуру. */
  blankOnly: boolean;
};

export type CuttingSource = {
  parts: CuttingPart[];
  excluded: { partId: string; number: string; name: string; reason: 'bent-panel' | 'unconfirmed-board' }[];
  previewOnly: boolean;
  notes: string[];
};

export type CuttingStock = {
  id: string;
  label: string;
  kind: 'sheet' | 'offcut';
  materialId: string;
  thicknessMm: number;
  widthMm: number;
  heightMm: number;
  quantity: number;
  grain: 'none' | 'x' | 'y';
  trimMm?: number;
};

export type CuttingSettings = {
  kerfMm: number;
  allowanceMm: number;
  trimMm: number;
  minOffcutMm: number;
  stock: CuttingStock[];
  grainByPart: Record<string, 'free' | 'u' | 'v'>;
};

export type CuttingPlacement = {
  partId: string;
  stockId: string;
  copy: number;
  xMm: number;
  yMm: number;
  rotation: 0 | 90;
};

export type CuttingRectangle = { xMm: number; yMm: number; widthMm: number; heightMm: number };

export type CuttingPlanSheet = {
  stockId: string;
  copy: number;
  usable: CuttingRectangle;
  placements: (CuttingPlacement & { widthMm: number; heightMm: number })[];
  offcuts: CuttingRectangle[];
  offcutsConfirmed: boolean;
};

export type CuttingPlan = {
  sheets: CuttingPlanSheet[];
  unplacedPartIds: string[];
};

export type CuttingDraft = { version: number; settings: CuttingSettings; plan: CuttingPlan };
export type CuttingReply = { revisionId: string; source: CuttingSource; draft: CuttingDraft | null };
