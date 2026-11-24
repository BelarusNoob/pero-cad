import { z } from 'zod';
import { furnitureTool, readStep, type StepContext } from './model-steps.js';
import { notesText, type SourceNote } from './reference-context.js';
import { buildStorageComposition } from './storage-composition.js';
import type { WebSpec } from './spec.js';

const labels = { shelves: 'внутренних полок', rods: 'штанг', drawers: 'выдвижных ящиков',
  flaps: 'откидных секций', mirrors: 'зеркальных дверей', hooks: 'крючков' } as const;
type Inventory = Record<keyof typeof labels, number>;
const kinds = Object.keys(labels) as (keyof Inventory)[];
const terms: Record<keyof Inventory, string> = {
  shelves: 'внутренн\\p{L}*\\s+пол(?:ок|к\\p{L}*)',
  rods: 'штанг\\p{L}*',
  drawers: 'выдвижн\\p{L}*\\s+ящик\\p{L}*',
  flaps: 'откидн\\p{L}*\\s+(?:секци|фасад|створк)\\p{L}*',
  mirrors: 'зеркальн\\p{L}*\\s+(?:двер|створк)\\p{L}*',
  hooks: 'крюч(?:ок|к\\p{L}*)',
};
const words: Record<string, number> = { один: 1, одна: 1, одну: 1, одно: 1, две: 2, два: 2, три: 3,
  четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10, одиннадцать: 11, двенадцать: 12 };
const quantity = '(\\d+|' + Object.keys(words).join('|') + ')';

export function specifiedStorageInventory(brief: string, notes: readonly SourceNote[]): Partial<Inventory> {
  // Separate product cards may describe different cabinets. Only enforce an unambiguous total.
  const cards = notes.filter(note => note.role === 'specification');
  const sources = [brief, ...(cards.length === 1 ? cards[0].requirements : [])];
  const result: Partial<Inventory> = {};
  for (const key of kinds) {
    const counts = new Set<number>();
    const pattern = new RegExp('(?<![\\p{L}\\d])' + quantity + '\\s*(?:шт\\.?\\s*)?(?:' + terms[key] + ')(?!\\p{L})', 'giu');
    for (const source of sources) for (const phrase of source.toLowerCase().split(/[;.!?\n]/u)) {
      if (/примерно|ориентиров|предполага|на кажд|в кажд|для кажд/iu.test(phrase)) continue;
      for (const match of phrase.matchAll(pattern)) {
        const before = phrase.slice(0, match.index);
        if (/(?:\b\d+\s*[-–—]|(?:до|от|или|по|не|около|минимум|максимум))\s*$/iu.test(before)) continue;
        const n = words[match[1]] ?? Number(match[1]);
        if (Number.isSafeInteger(n)) counts.add(n);
      }
    }
    if (counts.size === 1) result[key] = [...counts][0];
  }
  return result;
}

function actualInventory(spec: WebSpec): Inventory {
  const inside = new Set(spec.groups?.filter(group => group.moduleId).map(group => group.id));
  const solids = spec.solids ?? [], motions = spec.motions ?? [];
  return {
    shelves: spec.panels.filter(p => p.role === 'shelf' && !!p.groupId && inside.has(p.groupId)).length,
    rods: solids.filter(p => /^Штанга \d+$/u.test(p.name)).length,
    drawers: motions.filter(m => m.kind === 'drawer').length,
    flaps: motions.filter(m => m.tracks.some(t => t.type === 'hinge' && Math.abs(t.axis[1]) < .001)).length,
    mirrors: spec.panels.filter(p => p.role === 'front' && p.materialId === 'front-mirror-silver-4').length,
    hooks: solids.filter(p => /^Крючок \d+$/u.test(p.name)).length,
  };
}

const adjustment = z.object({ changes: z.array(z.object({
  action: z.enum(['set', 'remove']), path: z.array(z.union([z.string(), z.number().int().nonnegative()])).min(1).max(18),
  value: z.unknown().optional().describe('Новое JSON-значение для set. Элемент массива с индексом, равным его длине, будет добавлен.'),
}).strict()).min(1).max(100) }).strict();
const repairTool = furnitureTool('furniture_adjust_storage', 'Исправить только указанные поля в предложенной компоновке шкафов.', adjustment);

function adjust(candidate: unknown, changes: z.infer<typeof adjustment>['changes']): unknown {
  const edited: unknown = structuredClone(candidate);
  for (const change of changes) {
    let parent: unknown = edited;
    for (const [i, key] of change.path.entries()) {
      if (!parent || typeof parent !== 'object') throw Error('Неверный путь к полю компоновки.');
      const row = parent as Record<string, unknown>;
      const last = i === change.path.length - 1;
      if (typeof key === 'string' && (['__proto__','prototype','constructor'].includes(key) || Array.isArray(parent)) ||
          typeof key === 'number' && (!Array.isArray(parent) || key > parent.length))
        throw Error('Неверный путь к полю компоновки.');
      if (!last) {
        if (!Object.hasOwn(row, key)) throw Error('Поле компоновки отсутствует.');
        parent = row[key];
      } else if (change.action === 'remove') {
        if (!Object.hasOwn(row, key)) throw Error('Поле компоновки уже отсутствует.');
        if (Array.isArray(parent)) parent.splice(Number(key), 1);
        else delete row[key];
      } else {
        if (change.value === undefined) throw Error('Не задано новое значение поля компоновки.');
        row[key] = change.value;
      }
    }
  }
  return edited;
}

export async function verifiedStorageComposition(args: unknown, brief: string, notes: SourceNote[], ctx: StepContext) {
  const expected = specifiedStorageInventory(brief, notes);
  let candidate = args;
  for (let pass = 0; ; pass++) {
    try {
      const result = buildStorageComposition(candidate);
      const actual = actualInventory(result.spec);
      const differences = kinds.filter(key => expected[key] !== undefined && expected[key] !== actual[key]);
      if (differences.length) throw Error(differences.map(key =>
        labels[key] + ' по карточке ' + expected[key] + ', в конструкции ' + actual[key]).join('. '));
      return result;
    } catch (error) {
      if (pass >= 2) throw error;
      const issues = error instanceof z.ZodError ? error.issues.slice(0, 8).map(i => i.path.join('.') + ' ' + i.message).join('. ') :
        error instanceof Error ? error.message : 'Компоновка не проходит проверку.';
      ctx.report?.({stage:'validation',title:'Исправляю секции по чертежу и комплектации', detail:issues.slice(0, 200)});
      const result = await ctx.call({ messages: [
        { role:'system',content:'Исправь существующую JSON-компоновку только в местах расхождений. Передай path массивом строк и целых индексов от нуля. Не возвращай весь проект. Соотнеси изменения с назначением деталей на источниках. У откидных створок горизонтальная ось; высокие и антресольные створки без указания механизма могут быть обычными распашными дверями. Сохрани корректные размеры, фасады, движение, отделку и остальные детали.' },
        { role:'user',content:brief + '\n' + notesText(notes) + '\nТребуется исправить: ' + issues + '\nТекущие параметры:\n' + JSON.stringify(candidate) },
      ],tools:[repairTool],forceTool:repairTool.function.name,session:ctx.session,deadline:ctx.deadline},'planning');
      candidate = adjust(candidate, readStep(result, repairTool.function.name, adjustment).changes);
    }
  }
}
