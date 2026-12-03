export type DrawingFileFormat = 'svg' | 'png' | 'pdf';
export type AssemblyPackageFormat = 'pdf' | 'zip';

export type AssemblyDocumentView = {
  key: string;
  title: string;
  partIds: string[];
};

export type AssemblyDocumentScope = {
  key: string;
  kind: 'product' | 'module' | 'group';
  title: string;
  partIds: string[];
  views: AssemblyDocumentView[];
  pdfVolumesInZip?: true;
};

export type AssemblyDocumentPlan = {
  scopes: AssemblyDocumentScope[];
  orderNote: string;
  unresolvedB3dFasteners?: number;
  geometryNotes?: string[];
};
