export type PartLabelSearchScope = { projectId: string; revisionId: string; origin: string };

export type PartLabelCandidate = {
  partId: string;
  name: string;
  number?: string;
  modelIndex?: number;
  groupName?: string;
  sizeMm?: [number, number, number];
  drawingAvailable: boolean;
};

export type PartLabelSearchResult = { status: 'found'; candidates: PartLabelCandidate[] } |
  { status: 'no-match' | 'different-revision' | 'offcut' | 'unsupported-code' };

export type UseLabelReaderOptions = {
  onDecoded: (value: string) => void;
};
