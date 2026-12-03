export type WorkshopFixtureFault =
  | 'object-notes-geometry'
  | 'missing-catalog'
  | 'duplicate-catalog-entry'
  | 'duplicate-catalog-list'
  | 'unmatched-reference'
  | 'catalog-mesh'
  | 'catalog-edges'
  | 'instance-mesh'
  | 'missing-transform'
  | 'unexpected-flags'
  | 'fastener-params'
  | 'nested-reference'
  | 'invalid-hole-direction';

export function makeWorkshopB3dFixture(options?: {
  panels?: number;
  references?: number;
  omittedCuts?: number;
  fault?: WorkshopFixtureFault;
  labels?: { name?: string; position?: string }[];
}): Buffer;
