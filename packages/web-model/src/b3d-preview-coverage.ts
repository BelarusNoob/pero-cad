import type { Scene } from './spec.js';

export function b3dBodyCoverageNotes(scene: Scene): string[] {
  const sweeps = scene.unresolvedB3dSweepBodies ?? 0;
  const bends = scene.unresolvedB3dBendThickness ?? 0;
  const sections = scene.unresolvedB3dSectionFill ?? 0;
  const notes: string[] = [];
  if (Number.isSafeInteger(sweeps) && sweeps > 0) notes.push(`Тела без подтверждённого положения сечения — ${sweeps}.`);
  if (Number.isSafeInteger(bends) && bends > 0) notes.push(`Гибы без подтверждённой стороны толщины — ${bends}.`);
  if (Number.isSafeInteger(sections) && sections > 0) notes.push(`Тела с неподтверждённой заливкой сечения — ${sections}.`);
  return notes;
}
