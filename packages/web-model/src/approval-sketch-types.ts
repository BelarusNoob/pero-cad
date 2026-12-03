export type SketchPoint = [number, number];
export type SketchViewId = 'front' | 'top' | 'interior' | 'blank';

export type SketchDimension = {
  id: string;
  kind: 'dimension';
  axis: 'horizontal' | 'vertical';
  from: SketchPoint;
  to: SketchPoint;
  offsetMm: number;
};

export type SketchCallout = { id: string; kind: 'callout'; from: SketchPoint; to: SketchPoint; text: string };
export type SketchMark = SketchDimension | SketchCallout;

export type SketchView = {
  id: SketchViewId;
  title: string;
  widthMm: number;
  heightMm: number;
  paths: { d: string; fill: string }[];
  anchors: SketchPoint[];
  autoDimensions: SketchDimension[];
  note?: string;
};

export type SketchSheet = { id: string; viewId: SketchViewId; title: string; marks: SketchMark[]; showAuto: boolean };
export type SketchDraft = { title: string; orderNumber: string; sheets: SketchSheet[] };

export type SketchSource = { kind: 'blank' } | { kind: 'model'; projectId: string; revisionId: string; revisionNumber: number; title: string };
export type SketchCreate = { kind: 'blank' } | { kind: 'model'; projectId: string; revisionId: string };
export type SketchMaterial = { id: string; name: string; count: number };
export type SketchProjection = { views: SketchView[]; materials: SketchMaterial[] };
export type SketchSummary = { id: string; title: string; source: SketchSource; version: number; updatedAt: string };
export type ApprovalSketch = SketchSummary & { projection: SketchProjection; draft: SketchDraft };
