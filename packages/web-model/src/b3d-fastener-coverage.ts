export const verifyB3dFastenerHoles = 'Сверьте отверстия под крепёж с исходным B3D.';

export function unresolvedFastenersNote(count: number): string {
  return `Крепёж всего изделия без подтверждённой геометрии — ${count} экз.`;
}
