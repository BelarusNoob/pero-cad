export type DrawingPoint = [number, number];
export type DrawingSegment =
  | { type: 'line'; start: DrawingPoint; end: DrawingPoint }
  | { type: 'arc'; start: DrawingPoint; end: DrawingPoint; center: DrawingPoint; clockwise: boolean }
  | { type: 'circle'; center: DrawingPoint; radius: number };

export type PanelDrawingView = 'face-a' | 'face-b' | 'edge' | 'machining';

export type PanelDrawingEntry = {
  partId: string;
  number: string;
  name: string;
  materialName: string;
  sizeMm: [number, number, number];
  bent: boolean;
  edges: { index: number; lengthMm: number }[];
};

export type DrawingOperation = {
  number: number;
  kind: 'hole' | 'milling';
  face: 'A' | 'B';
  depthMm: number;
  diameterMm?: number;
  through?: boolean;
  profile?: DrawingPoint[];
  edgeIndex?: number;
};

export type PanelDrawing = {
  entry: PanelDrawingEntry;
  view: PanelDrawingView;
  title: string;
  widthMm: number;
  heightMm: number;
  paths: { kind: 'outline' | 'cutout' | 'milling'; segments: DrawingSegment[]; operation?: number }[];
  holes: { operation: number; center: DrawingPoint; diameterMm: number; through: boolean }[];
  operations: DrawingOperation[];
  notes: string[];
};
