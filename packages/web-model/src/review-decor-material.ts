type ReviewDecorMaterial = {
  id: string;
  sourceMaterialId?: string;
  baseMaterialId?: string;
  name: string;
  kind: string;
  unit?: string;
};

const protectedId = /^front-(?:glass|mirror)(?:-|$)/iu;
const protectedName = /стекл|зеркал|\bglass\b|\bmirror\b/iu;

export function isReviewDecorMaterial(material?: ReviewDecorMaterial | null): boolean {
  if (!material || material.unit !== 'м²' || (material.kind !== 'board' && material.kind !== 'front')) return false;
  const identities = [material.id, material.baseMaterialId, material.sourceMaterialId];
  return !identities.some(id => id && protectedId.test(id)) && !protectedName.test(material.name);
}
