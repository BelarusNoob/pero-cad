export type ProductionCheckKind = 'overlap' | 'duplicate' | 'fastener' | 'hinge-shelf' | 'edge';

export type ProductionFinding = {
  kind: ProductionCheckKind;
  severity: 'warning' | 'info';
  partIds: string[];
  message: string;
  volumeMm3?: number;
  angleDegrees?: number;
  contourIndex?: number;
  segmentIndex?: number;
};

export type ProductionCheckStatus = {
  kind: ProductionCheckKind;
  coverage: 'checked' | 'partial' | 'unavailable';
  examined: number;
  note?: string;
  unresolvedB3dFasteners?: number;
};

export type ProductionChecks = {
  findings: ProductionFinding[];
  checks: ProductionCheckStatus[];
};
