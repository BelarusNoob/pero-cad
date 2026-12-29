import { expect, it, vi } from 'vitest';
import { manualTool, type Reference } from '../../studio/library/references.js';

function sources():Reference[] {
  return [
    {manufacturer:'Завод',title:'Петля',url:'https://example.test/guide.pdf#page=8',
      page:'8, 11',summary:'Версия под стекло',parameters:{'Толщина':'4–6 мм','Угол':'95°'}},
    {manufacturer:'Мастерская',title:'Опора',url:'https://example.test/foot?id=3',
      summary:'Пластина со скрытым крепежом',parameters:{'Отступ':'3,5 мм'}},
    {manufacturer:'Завод',title:'Ролик',url:'https://example.test/rail',
      summary:'Для направляющей',parameters:{'Диаметр':'17 мм'}},
  ];
}

async function read(tool:ReturnType<typeof manualTool>, ids?:number[]) {
  const result=await tool.execute('lookup',ids===undefined?{}:{ids});
  const first=result.content[0];
  if(first.type!=='text')throw new Error('Ожидалась справка в виде текста.');
  return JSON.parse(first.text);
}

it('по умолчанию выдаёт только нумерованное оглавление, даже если список пуст',async()=>{
  const cards=sources();
  const tool=manualTool(cards);
  expect(tool.name).toBe('consult_manual');
  expect(tool.replay).toBe('safe');
  expect(await read(tool)).toEqual({items:cards.map(({title,manufacturer},i)=>({id:i+1,manufacturer,title}))});
  expect(await read(manualTool([]))).toEqual({items:[]});
});

it('по номерам передаёт точные параметры, URL и страницы в запрошенном порядке без сетевых обращений',async()=>{
  const cards=sources();
  const network=vi.fn();
  vi.stubGlobal('fetch',network);
  try {
    const tool=manualTool(cards);
    expect(await read(tool,[2,1])).toEqual({items:[{id:2,...cards[1]},{id:1,...cards[0]}]});
    expect(await read(tool,[3])).toEqual({items:[{id:3,...cards[2]}]});
    expect(network).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it('не допускает подмену источника и исключает внутренние поля сервера',async()=>{
  const original=sources();
  const cards=original.map(card=>({...structuredClone(card),privatePath:'local-folder'}));
  const tool=manualTool(cards);
  cards[0].parameters['Толщина']='меньше';
  cards.reverse();
  expect(await read(tool,[1])).toEqual({items:[{id:1,...original[0]}]});
});

it('отклоняет запрос целиком при неверном номере, чужом поле или отмене',async()=>{
  const tool=manualTool(sources());
  for(const ids of [[0],[1,4],[-1],[1.5],[NaN]])await expect(read(tool,ids)).rejects.toThrow();
  const request={ids:[1],url:'https://example.test/outside'};
  await expect(tool.execute('lookup',request)).rejects.toThrow();
  await expect(tool.execute('lookup',{ids:[1]},AbortSignal.abort())).rejects.toThrow();
});

it('проверяет формат источника и не включает его закрытые значения в диагностику',()=>{
  const card=sources()[0];
  for(const url of ['file:///private.txt','https://user:private@example.test/a','javascript:private()']){
    expect(()=>manualTool([{...card,url}])).toThrow('Некорректная карточка справочника.');
  }
});
