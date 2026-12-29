import type { codes } from './approval3d-knowledge-codes.js';

export type KnowledgeMode = 'library' | 'pilot';
export type KnowledgeIndex = { readonly mode: KnowledgeMode; readonly cards: readonly KnowledgeCard[] };

type Vec = readonly [x: number, y: number, z: number];
type Panel = readonly [
  role: number, stock: number, flags: number, thickness: number, edges: number | null,
  operations: number, min: Vec | null, size: Vec, width?: number, height?: number,
];
type Axis = readonly [diameter: number, depth: number, mode: number] | readonly [
  diameter: number, depth: number, mode: number, x: number, y: number, z: number,
  directionOrEnd: number | Vec, ...targets: number[],
];
type Fitting = readonly [
  flags: number, fit: number, axes: readonly Axis[], triangles?: number,
  x?: number, y?: number, z?: number, rx?: number, ry?: number, rz?: number, rw?: number,
];
type Motion = readonly [
  flags: number, origin: Vec | null, vector: Vec | null, limit: number | null, shift: number | null,
  duration: number | null, panels: readonly number[], fittings: readonly number[],
];
type Settings = readonly (readonly [
  key: number, value: number | boolean | (typeof codes.templateEnums)[number] | Settings,
])[];

export interface KnowledgeCard {
  readonly id: string;
  readonly s: readonly [
    bucket: 0 | 1 | 2, format: number, scope: number, evidence: number, family: number, profiles: readonly number[],
  ];
  readonly h: readonly [allHints: number, rootHints: number, folder: number, flags: number];
  readonly r: number;
  readonly z?: readonly [occurrences: number, sources: number];
  readonly l?: readonly (readonly [source: string] | readonly [source: string, previous: string, pattern: string])[];
  readonly n?: readonly [
    panels: number, own: number, fittings: number, meshes: number | null, missingPoses: number | null,
    invalidLinks: number | null, unreadMeshes: number | null, axes: number, placed: number | null,
    oneTarget: number | null, manyTargets: number | null, motions: number,
  ];
  readonly b?: readonly [mode: 1 | 2 | 3, x: number, y: number, z: number];
  readonly d?: readonly [
    scheme: number, widthAxis: 0 | 2, depthAxis: 0 | 2, width: number, height: number, depth: number,
    wall: number, rail: number, railHeight: number, bottom: number, rise: number, overlapMin: number,
    overlapMax: number, insetMin: number, insetMax: number, gapMin: number | null, gapMax: number | null,
  ];
  readonly p?: readonly Panel[];
  readonly f?: readonly Fitting[];
  readonly m?: readonly Motion[];
  readonly x?: readonly (readonly [type: number, count: number])[];
  readonly t?: readonly [
    type: 'StandartBox' | 'BoardBox' | 'SysBox' | number, fragments: number | null, tree: Settings,
  ];
}
