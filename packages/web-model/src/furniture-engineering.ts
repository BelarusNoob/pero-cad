import { readFileSync } from 'node:fs';
import type { ModelCall } from './go.js';

const manual = readFileSync(new URL('../skills/furniture-engineer/SKILL.md', import.meta.url), 'utf8');
const chapters = new Map([...manual.matchAll(/^## ([^\r\n]+)\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm)]
  .map(match => [match[1].trim(), match[2].trim()]));
const stages = {observe:['Наблюдение'], estimate:['Оценка'], design:['Конструкция','Материалы','Проверка'], materials:['Материалы'], review:['Проверка']} as const;
const sourceTopics=[
  ['Blum',/\bblum\b|присадк|монтажн\p{L}* таблиц|петл[яией]|петель/iu],
  ['EGGER',/\begger\b|евродекор|eurodekor|облицовк|кромлени/iu],
  ['USDA',/влажност|усушк|набухани|движени\p{L}* древесин/iu],
  ['Häfele',/\bloox|\bled|светодиод|драйвер|рассеивател/iu],
  ['Wealden Tool',/пальц|выемк|захват|finger[- ]?pull/iu],
] as const;
const sources=(chapters.get('Первичные источники')??'').split(/\r?\n/);
export const ENGINEERING_SKILL_VERSION = 'furniture-engineer/4';
export function engineeringInstructions(stage: keyof typeof stages): string {
  return [ENGINEERING_SKILL_VERSION, ...(stage==='observe'?[]:['Основания']), ...stages[stage]].map((key,i) => {
    if (i===0) return key;
    const section=chapters.get(key);
    if(!section) throw Error('Отсутствует раздел инженерного навыка: '+key);
    return section;
  }).join('\n');
}

/** Attach only the relevant chapters of the versioned manual to the actual provider request. */
export function withEngineeringInstructions(input: ModelCall): unknown[] {
  const operation = input.outputValidator?.operation ?? input.forceTool ?? '';
  const stage = /dimension/u.test(operation) ? 'estimate' : /materi|finish|stock/u.test(operation) ? 'materials' :
    input.stage === 'review' || input.stage === 'validation' ? 'review' :
    input.stage === 'reference' || input.stage === 'detail' || /perceive|reference|^planner_(?:room|furniture)_plan$/u.test(operation)
      ? 'observe' : 'design';
  const first = input.messages[0] as {role?:string;content?:unknown}|undefined;
  const recentText=input.messages.slice(-3).flatMap(message=>{
    const m=message as {role?:string;content?:unknown};
    if(m.role!=='user')return [];
    if(typeof m.content==='string')return [m.content];
    return Array.isArray(m.content)?m.content.filter(block=>block?.type==='text'&&typeof block.text==='string').map(block=>block.text):[];
  }).join('\n');
  const references=stage==='observe'||stage==='estimate'?[]:sourceTopics.flatMap(([publisher,topic])=>{
    const reference=topic.test(recentText)?sources.find(row=>row.startsWith('- '+publisher+'.')):undefined;
    return reference?[reference]:[];
  });
  const guide = [engineeringInstructions(stage), ...references].join('\n');
  if (first?.role === 'system' && typeof first.content === 'string') {
    if (first.content.includes(ENGINEERING_SKILL_VERSION)) return input.messages;
    return [{ ...first, content: first.content+'\n\n'+guide }, ...input.messages.slice(1)];
  }
  return [{role:'system',content:guide}, ...input.messages];
}
