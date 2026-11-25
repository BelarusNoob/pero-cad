import type { WebSpec } from './spec.js';

type PhotoHardware = {
  drawers?: { name: string; count?: number };
  hinges?: string;
  lightKelvin?: number;
  recessed: boolean;
  push: boolean;
};

/** A visual caption may guess a runner series. Keep the series the order actually specifies. */
export function describedCaseworkName(name:string|undefined,hardware:PhotoHardware):string|undefined {
  const runner=hardware.drawers?.name;
  if(!name||!runner)return name;
  const brand=runner.split(' ')[0];
  const match=/(?<!\p{L})(blum|boyard)\s+[\p{L}\d-]+/iu.exec(name);
  if(!match || match[1].toUpperCase()!==brand || !/ящик|направляющ|drawer|runner/iu.test(name.slice(0,match.index).split(/[,;()]/u).at(-1)??''))return name;
  return name.slice(0,match.index)+runner+name.slice(match.index+match[0].length);
}

export function photoCaseworkHardware(lines: readonly string[]): PhotoHardware {
  const drawers = new Map<string, Set<number>>();
  const hinges = new Set<string>(), light = new Set<number>();
  const source = lines.join('\n').normalize('NFKC').replaceAll('ё', 'е');
  for (const line of source.split(/[;\n]/u)) {
    if (/выдвижн\p{L}*|ящик|направляющ|drawers?|runners?/iu.test(line) || /^(?:\s*\d+\s*шт.*)?\s*(?:blum\s+(?:tandem|тандем)|boyard\s+(?:старт|start))/iu.test(line)) {
      for (const match of line.matchAll(/(?<!\p{L})(?:(\d+)\s*шт(?:ук[аи]?)?\.?\s*[-:—–]?\s*)?(BLUM\s+(?:TANDEM|ТАНДЕМ)|BOYARD\s+(?:СТАРТ|START))(?!\p{L})/giu)) {
        const name = /^blum/iu.test(match[2]) ? 'BLUM TANDEM' : 'BOYARD СТАРТ';
        const quantities = drawers.get(name) ?? new Set<number>();
        if (match[1] && Number.isSafeInteger(Number(match[1]))) quantities.add(Number(match[1]));
        drawers.set(name, quantities);
      }
    }
    for (const match of line.matchAll(/петл\p{L}*\s*[:—–-]?\s*(BLUM|BOYARD|HETTICH)(?!\p{L})/giu)) hinges.add(match[1].toUpperCase());
    if (/\bLED\b|подсветк|светодиод/iu.test(line)) {
      for (const match of line.matchAll(/(?<![\d.,])([2-7]\d{3})\s*(?:°\s*)?[kк](?!\p{L})/giu)) light.add(Number(match[1]));
    }
  }
  const named = drawers.size === 1 ? [...drawers][0] : undefined;
  return {
    ...(named && { drawers: { name: named[0], ...(named[1].size === 1 && { count: [...named[1]][0] }) } }),
    ...(hinges.size === 1 && { hinges: [...hinges][0] }), ...(light.size === 1 && { lightKelvin: [...light][0] }),
    recessed: /фрезерованн\p{L}*\s+(?:встроенн\p{L}*\s+)?(?:ручк|захват)|ручк\p{L}*\s+фрезерованн|recessed\s+(?:pull|handle)/iu.test(source),
    push: /(?:от|при)\s+нажати\p{L}*|откр\p{L}*\s+нажатием|push[- ]to[- ]open/iu.test(source),
  };
}

/** Keep the operator's selected fitting series on the actual moving assemblies, with no fabricated article. */
export function applyPhotoCaseworkHardware(spec: WebSpec, hardware: PhotoHardware, pushParts: ReadonlySet<string>): WebSpec {
  if (!spec.groups || !hardware.drawers && !hardware.hinges && !pushParts.size) return spec;
  const moving = new Map((spec.motions ?? []).map(motion => [motion.id, motion]));
  const groups = spec.groups.map(group => {
    const motion = moving.get(group.id);
    if (!motion) return group;
    const brand = motion.kind === 'drawer' ? hardware.drawers?.name :
      motion.tracks.some(track => track.type === 'hinge' && Math.abs(track.axis[1]) > .999) ? hardware.hinges : undefined;
    const method = motion.tracks.some(track => track.partIds.some(id => pushParts.has(id))) ? 'Открывание нажатием' : undefined;
    if (!brand && !method) return group;
    return { ...group, properties: { ...group.properties, ...(brand && { PERO_HARDWARE_BRAND: brand }),
      ...(method && { PERO_OPENING_METHOD: method }) } };
  });
  return { ...spec, groups };
}
