export type DrawerFrontFit = 'inset' | 'overlay';

/** Read a literal instruction for the drawer faces themselves. */
export function requestedDrawerFrontFit(text: string): DrawerFrontFit | undefined {
  const available = new Set<DrawerFrontFit>();
  for (const clause of text.normalize('NFKC').replaceAll('ё', 'е').split(/[;.!?\n]+/u)) {
    if (!/фасад|лицев\p{L}*\s+панел|drawer fronts?/iu.test(clause) ||
        /(?:не\s+(?:делай|нужн|вкладн|накладн)|без\s+(?:вкладн|накладн))/iu.test(clause)) continue;
    if (/вкладн\p{L}*\s+(?:ящичн\p{L}*\s+)?фасад|фасад\p{L}*\s+(?:сделай\s+)?вкладн|внутр\p{L}*\s+про[её]м\p{L}*\s+корпус|\binset\s+drawer fronts?\b/iu.test(clause))
      available.add('inset');
    if (/накладн\p{L}*\s+(?:ящичн\p{L}*\s+)?фасад|фасад\p{L}*\s+(?:сделай\s+)?накладн|перекрыв\p{L}*\s+торц|\boverlay\s+drawer fronts?\b/iu.test(clause))
      available.add('overlay');
  }
  return available.size === 1 ? [...available][0] : undefined;
}
