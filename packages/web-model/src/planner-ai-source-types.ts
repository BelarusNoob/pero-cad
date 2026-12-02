export type PlannerAiSourceKind = 'room-plan' | 'furniture-diagram' | 'reference';
export type PlannerAiSourceMime = 'application/pdf' | 'image/jpeg' | 'image/png';

export interface PlannerAiSource {
  id: string;
  kind: PlannerAiSourceKind;
  name: string;
  mimeType: PlannerAiSourceMime;
  byteLength: number;
  sha256: string;
  pageCount: number;
  originalUrl: string;
}

export interface PlannerAiRendition {
  id: string;
  sourceId: string;
  page: number;
  previewUrl: string;
  widthPx: number;
  heightPx: number;
  sha256: string;
}

export interface PlannerSourceLabel {
  text: string;
  source: 'pdf-text' | 'ocr';
  box: [number, number, number, number];
  confidence?: number;
}

export interface PlannerAiSourceRef {
  sourceId: string;
  renditionId: string;
  kind: PlannerAiSourceKind;
  page: number;
  sourceSha256: string;
}
