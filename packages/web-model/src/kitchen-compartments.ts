import { z } from 'zod';
import { size, title } from './geometry-schema.js';
import { kitchenModuleSchema, type KitchenRun } from './kitchen-layout.js';
import { modelError } from './spec.js';

type KitchenModule = KitchenRun['modules'][number];
type InstalledEquipment = NonNullable<KitchenModule['equipment']>;
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/);
const common = { id, name: title, height: size.min(100) };
const plainFront = z.enum(['slab', 'frame']);
const facade = z.enum(['slab', 'frame', 'glass', 'lift']);
const shelves = z.number().int().min(0).max(20);
const doors = z.number().int().min(1).max(6);
const appliance = z.enum(['oven', 'microwave', 'compact-device', 'dishwasher', 'refrigerator', 'coffee-machine']);

const compartment = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('doors'), doors: doors.optional(), shelves: shelves.optional(),
    front: facade.optional(), glass: z.enum(['graphite', 'clear']).optional() }).strict(),
  z.object({ ...common, kind: z.literal('drawers'), drawers: z.number().int().min(1).max(12), front: plainFront.optional() }).strict(),
  z.object({ ...common, kind: z.literal('pullout'), trays: z.number().int().min(1).max(20), front: plainFront.optional() }).strict(),
  z.object({ ...common, kind: z.literal('open'), shelves: shelves.optional() }).strict(),
  z.object({ ...common, kind: z.literal('appliance'), equipment: appliance, slideOut: z.boolean().optional() }).strict(),
  z.object({ ...common, kind: z.literal('sink'), doors: doors.optional(), front: plainFront.optional() }).strict(),
]);

export const compactCompartmentsSchema = z.object({ parts: z.array(compartment).min(1).max(8) }).strict()
  .superRefine(({ parts }, issues) => {
    const ids = new Set<string>();
    for (const [index, part] of parts.entries()) {
      if (ids.has(part.id)) issues.addIssue({ code: 'custom', path: ['parts', index, 'id'], message: 'У зоны должен быть уникальный id.' });
      ids.add(part.id);
      if (part.kind === 'doors' && part.glass !== undefined && part.front !== undefined && part.front !== 'glass')
        issues.addIssue({ code: 'custom', path: ['parts', index, 'glass'], message: 'Стекло задаётся только для фасада glass.' });
    }
  });

type Part = z.infer<typeof compartment>;
type Zone = NonNullable<KitchenModule['zones']>[number];
type Slot = Pick<KitchenModule, 'id' | 'name' | 'width' | 'height' | 'depth' | 'finishes'> & {
  kind?: KitchenModule['kind'];
  equipment?: InstalledEquipment;
};

function fail(slot: Slot, detail: string): never {
  throw modelError('MODEL_INVALID', `«${slot.name}» — ${detail}`);
}

function verifyKnownEquipment(slot: Slot, parts: Part[]) {
  const expected = slot.equipment;
  const niches = parts.filter(part => part.kind === 'appliance');
  if (!expected) {
    if (slot.kind === 'appliance' && niches.length === 0) fail(slot, 'укажите технику в открытой нише.');
    if (slot.kind === 'sink' && !parts.some(part => part.kind === 'sink')) fail(slot, 'сохраните заявленную мойку.');
    return;
  }
  if (expected.kind === 'sink') {
    const sinks = parts.filter(part => part.kind === 'sink');
    if (sinks.length === 0) fail(slot, 'сохраните заявленную мойку.');
    if (sinks.length > 1) fail(slot, 'заявленная мойка должна относиться к одной зоне.');
    return;
  }
  if (expected.kind === 'cooktop') {
    const top = parts.at(-1);
    if (top?.kind !== 'open' && (top?.kind !== 'doors' || top.front === 'glass' || top.glass))
      fail(slot, 'для заявленной варочной панели нужна свободная верхняя зона под столешницей.');
    return;
  }
  const matching = niches.filter(part => part.equipment === expected.kind);
  if (!matching.length) fail(slot, `в зонах отсутствует заявленная техника ${expected.kind}.`);
  if (matching.length > 1) fail(slot, 'заявленная техника должна относиться к одной зоне.');
  if (expected.cutout) fail(slot, 'открытая ниша для техники не принимает вырез столешницы.');
  if (matching.some(part => expected.slideOut !== undefined && part.slideOut !== undefined && part.slideOut !== expected.slideOut))
    fail(slot, 'условие выдвижения техники отличается от заявленного.');
}

function zone(part: Part, slot: Slot): Zone {
  switch (part.kind) {
    case 'doors': return part.glass && part.front === undefined ? { ...part, front: 'glass' } : part;
    case 'pullout': {
      const { trays, ...section } = part;
      return { ...section, shelves: trays };
    }
    case 'appliance': {
      const { equipment, slideOut, ...section } = part;
      const source = slot.equipment?.kind === equipment ? slot.equipment : undefined;
      return { ...section, equipment: { ...source, kind: equipment, slideOut: slideOut ?? source?.slideOut } };
    }
    case 'sink': return slot.equipment?.kind === 'sink' ? { ...part, equipment: slot.equipment } : part;
    default: return part;
  }
}

export function moduleFromCompartments(slot: Slot, parts: readonly Part[], onAssumption?: (text: string) => void): KitchenModule {
  const parsed = compactCompartmentsSchema.safeParse({ parts });
  if (!parsed.success) fail(slot, parsed.error.issues[0]?.message ?? 'проверьте состав зон.');
  const accepted = parsed.data.parts;
  verifyKnownEquipment(slot, accepted);
  const total = accepted.reduce((sum, part) => sum + part.height, 0);
  if (slot.height !== undefined && Math.abs(total - slot.height) > .05)
    fail(slot, `сумма высот зон ${total} мм, высота шкафа ${slot.height} мм.`);
  const zones = accepted.map(part => zone(part, slot));
  if (slot.equipment?.kind === 'cooktop') zones[zones.length - 1].equipment = slot.equipment;
  const commonModule = { id: slot.id, name: slot.name, width: slot.width, height: slot.height ?? total,
    ...(slot.depth !== undefined && { depth: slot.depth }), ...(slot.finishes && { finishes: slot.finishes }) };
  const result = kitchenModuleSchema.safeParse(zones.length === 1
    ? { ...zones[0], ...commonModule }
    : { ...commonModule, kind: zones[0].kind, zones });
  if (!result.success) fail(slot, result.error.issues[0]?.message ?? 'не удалось собрать зоны шкафа.');
  if (slot.height === undefined) onAssumption?.(`Для шкафа «${slot.name}» принята эскизная высота ${total} мм по сумме зон.`);
  if (slot.depth === undefined) onAssumption?.(`Глубина шкафа «${slot.name}» берётся из размеров ряда для эскиза.`);
  return result.data;
}
