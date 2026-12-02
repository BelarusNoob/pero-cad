import { expect, it } from 'vitest';
import { engineeringInstructions, withEngineeringInstructions } from '../src/furniture-engineering.js';
import type { ModelCall } from '../src/go.js';

it('доставляет проверяемые инженерные правила в системную инструкцию в формате текущей операции',()=>{
  const call:ModelCall={session:'check',deadline:Infinity,stage:'reference',forceTool:'furniture_perceive_photo_dimensions',tools:[],messages:[
    {role:'system',content:'Верни JSON разметки.'},{role:'user',content:'Оцени размеры панели.'}]};
  const messages=withEngineeringInstructions(call) as {role:string;content:string}[];
  expect(messages).toHaveLength(2);
  expect(messages[0].content).toContain('Верни JSON');
  expect(messages[0].content).toContain('смещённой плоскости');
  expect(messages[0].content).toContain('эскизные допущения');
  expect(withEngineeringInstructions({...call,messages})).toBe(messages);
  expect(engineeringInstructions('design')).toContain('нагрузка');
  expect(engineeringInstructions('materials')).toContain('шпон');
  expect(engineeringInstructions('review')).toContain('монтажной таблицей');
  expect(messages[0].content).not.toContain('https://');
  expect(engineeringInstructions('observe').length).toBeLessThan(350);
  const guidance=withEngineeringInstructions({...call,stage:'review',forceTool:'furniture_check',messages:[
    {role:'system',content:'Проверь план.'},{role:'user',content:[{type:'text',text:'Фурнитура BLUM, LED 3500 K'}]}]})[0] as {content:string};
  expect(guidance.content).toContain('https://publications.blum.com/');
  expect(guidance.content).toContain('https://files.hafele.co.uk/');
  expect(guidance.content).not.toContain('https://www.egger.com/');
});

it.each(['planner_room_plan', 'planner_furniture_plan'])('передаёт операции %s правила чтения исходника', operation => {
  const task = 'Прочитай подписанные размеры и верни JSON.';
  const call: ModelCall = { session: 'planner-source', deadline: Infinity, stage: 'planning', tools: [],
    outputValidator: { operation, validate: () => true },
    messages: [{ role: 'system', content: task }, { role: 'user', content: 'Построй помещение по плану.' }],
  };
  const first = withEngineeringInstructions(call)[0] as { content: string };
  expect(first.content).toBe(task + '\n\n' + engineeringInstructions('observe'));
});
