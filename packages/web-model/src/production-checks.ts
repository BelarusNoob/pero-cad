import { checkProductionJoints } from './production-joints.js';
import { checkProductionOverlaps } from './production-overlap.js';
import type { ProductionChecks } from './production-checks-types.js';
import type { Scene } from './spec.js';

export function calculateProductionChecks(scene: Scene, glb: Buffer): ProductionChecks {
  const geometry = checkProductionOverlaps(scene, glb);
  const joints = checkProductionJoints(scene, glb);
  return {
    findings: [...geometry.findings, ...joints.findings],
    checks: [...geometry.checks, ...joints.checks],
  };
}
