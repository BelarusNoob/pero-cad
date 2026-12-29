// Общий договор сервера и просмотрщика. Длины в мм, углы в градусах.
const families = ['desk', 'dresser', 'wardrobe', 'pedestal', 'drawer', 'case', 'shelf', 'bed'] as const;
const mechanisms = [
  'runner', 'concealed', 'hinge', 'lift', 'drop', 'slide', 'fold', 'push', 'handle', 'gas', 'support', 'lock', 'hanger',
] as const;

export type KnowledgeQuery = {
  version: 1;
  family?: typeof families[number];
  mechanism?: typeof mechanisms[number];
  width?: number;
  height?: number;
  depth?: number;
  drawers?: number;
  doors?: number;
  wall?: number;
  bottom?: number;
  gap?: number;
  travel?: number;
  limit?: number;
};

function validField(key: PropertyKey, value: unknown): boolean {
  if (key === 'version') return value === 1;
  if (key === 'family') return families.some(family => family === value);
  if (key === 'mechanism') return mechanisms.some(mechanism => mechanism === value);
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  switch (key) {
    case 'limit': return Number.isInteger(value) && value >= 1 && value <= 8;
    case 'doors': case 'drawers': return Number.isInteger(value) && value >= 0 && value <= 128;
    case 'width': case 'height': case 'depth': case 'travel': return value > 0 && value <= 12000;
    case 'bottom': case 'wall': return value > 0 && value <= 100;
    case 'gap': return value >= 0 && value <= 100;
    default: return false;
  }
}

export function isKnowledgeQuery(value: unknown): value is KnowledgeQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'version')) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return false;
  const fields = Reflect.ownKeys(value);
  return (fields.length !== 2 || !Object.hasOwn(value, 'limit')) &&
    fields.every(key => validField(key, Reflect.get(value, key)));
}

export type KnowledgeMotion = {
  kind: 'side' | 'upper' | 'lower' | 'sliding' | 'extension' | 'complex';
  angle?: number;
  travel?: number;
};

export type KnowledgeItem = {
  id: string;
  scope: 'model' | 'assembly' | 'mechanism' | 'component' | 'fragment';
  familyHint?: string;
  panels?: {
    read: number;
    groups: {
      roleHint?: string;
      stockHint?: string;
      thickness: number;
      machined: boolean;
      count: number;
    }[];
    truncated?: true;
  };
  placements?: number;
  axisDefinitions?: number;
  dimensions?: {
    basis: 'drawer' | 'panels' | 'partial' | 'component';
    orientation: 'drawer' | 'front' | 'extension' | 'assumed';
    widthAxis: 'X' | 'Z';
    width: number;
    height: number;
    depth: number;
  };
  drawer?: {
    scheme: number;
    wall: number;
    bottom: number;
    rise: number;
    overlap: [number, number];
    gaps?: [number | null, number | null];
  };
  mechanism?: {
    kind: NonNullable<KnowledgeQuery['mechanism']>;
    basis: 'motionFitHint' | 'motion' | 'fitHint' | 'rootHint' | 'subgroupHint';
  };
  motion?: KnowledgeMotion;
  estimated?: { drawers?: number; doors?: number };
  reasons: string[];
  warnings: string[];
};

export type KnowledgeReport = {
  version: 1;
  releaseAllowed: false;
  total: number;
  matched: number;
  items: KnowledgeItem[];
  suggestions?: KnowledgeItem[];
  overview?: { panelBounds: number; partialBounds: number; drawerCandidates: number; withMotions: number };
  message?: string;
};
