type Vector = [number, number, number];
export type Sources = Record<'width' | 'height' | 'depth', 'assumed' | 'confirmed' | 'calculated'>;
export interface ApprovalScene {
  name: string;
  size: Vector;
  dimensionSources: Sources;
  assumptions: string[];
  questions: string[];
  parts: Array<{
    id: string;
    name: string;
    size: Vector;
    center: Vector;
    material: string;
    grain?: 'x' | 'y' | 'z';
    motion?: string;
    outline?: Array<[number, number]>;
    role?: 'handle';
  }>;
  motions: Array<{ id: string; name: string; kind: 'hinge' | 'slide'; delta?: Vector }>;
  materials: Record<string, { color: string }>;
}
export function compile(spec: unknown): ApprovalScene;
export function overallSize(scene: ApprovalScene): Vector;
export function inspect(scene: ApprovalScene): {
  ok: boolean;
  errors: string[];
  warnings: string[];
  bodySize?: Vector;
  overallSize?: Vector;
};
