export type CadPartLabel = {
  kind: 'part';
  key: string;
  partId: string;
  number: string;
  name: string;
  groupName?: string;
  sizeMm?: [number, number, number];
  drawingAvailable: boolean;
};

export type CadOffcutLabel = {
  kind: 'offcut';
  key: string;
  number: string;
  stockLabel: string;
  materialName: string;
  sizeMm: [number, number, number];
  grain: 'none' | 'x' | 'y';
  cuttingVersion: number;
};

export type CadLabel = CadPartLabel | CadOffcutLabel;

export type CadLabelIndex = {
  revisionId: string;
  revisionNumber: number;
  parts: CadPartLabel[];
  offcuts: CadOffcutLabel[];
  currentOffcuts: { cuttingVersion: number; count: number } | null;
};

export type CadLabelLookup = {
  projectId: string;
  revisionId: string;
  revisionNumber: number;
  assignmentId?: string;
  label: CadLabel;
};
