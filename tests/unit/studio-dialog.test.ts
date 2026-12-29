import { expect, it, vi } from 'vitest';
import { askTool, userMessage, type Questions } from '../../studio/agent/dialog.js';

it('передаёт задачу целиком, включая переносы и неоднозначные пожелания', () => {
  const text = '  Сверху шпон, внутри как на фото.\nПод скосом места мало, подбери открывание.  ';
  expect(userMessage({text}, 234)).toEqual({role:'user', content:text, timestamp:234});
});

it('оставляет вход без подписи для нескольких фотографий и сохраняет порядок и копии', () => {
  const images = [
    {type:'image' as const, mimeType:'image/png', data:'AAEC'},
    {type:'image' as const, mimeType:'image/jpeg', data:'AQID'},
  ];
  const message = userMessage({images}, 1);
  expect(message.content).toEqual(images);
  images[0].data = 'AAAA';
  expect(message.content[0]).toMatchObject({data:'AAEC'});
});

it('сохраняет каждую пометку с редакцией и деталью, каждый ответ и все пожелания в том же сообщении', () => {
  const input = {
    text:'Оставь остальное на месте и замени опоры.',
    images:[{type:'image' as const, mimeType:'image/jpeg', data:'AQID'}],
    notes:[
      {revisionId:'r-2',partId:'upper',text:'Здесь шпон.'},
      {revisionId:'r-1',partId:'bottom',text:'Верни цвет с первой версии.'},
    ],
    answers:[
      {question:'Какой высоты?',answer:'780 мм с ножками.'},
      {question:'Подъём или петли?',answer:'Петли'},
    ],
  };
  const msg = userMessage(input, 1);
  expect(msg.content).toHaveLength(6);
  expect(msg.content[0]).toEqual({type:'text',text:input.text});
  expect(msg.content[1]).toEqual(input.images[0]);
  for (const [i, info] of [...input.notes, ...input.answers].entries()) {
    const block = msg.content[i+2];
    expect(block).toHaveProperty('type','text');
    for (const value of Object.values(info)) expect(block).toHaveProperty('text',expect.stringContaining(value));
  }
});

it('отклоняет пустые сообщения, отсутствующие привязки и внешние ссылки вместо данных изображения', () => {
  for(const input of [
    {}, {text:'   ', images:[]}, {notes:[{revisionId:'',partId:'left',text:'Здесь'}]},
    {text:'Сохрани все пожелания',answers:[{question:'Высота?',answer:' '}]},
    {images:[{type:'image' as const,mimeType:'image/png',data:'https://example.test/1'}]},
  ]) expect(()=>userMessage(input,1)).toThrow();
});

it('выдаёт все вопросы с необязательными вариантами, изображениями и ракурсами, затем ждёт ответа', async () => {
  const receive = vi.fn(async (_input:Questions)=>{});
  const tool=askTool(receive,()=>({imageCount:2,hasModel:true}));
  expect(tool.name).toBe('ask_user');
  const questions:Questions=[
    {question:'Какой высоты должна быть полка?'},
    {question:'Какой цвет фасада?',options:['Синий','Серый'],imageIndex:1},
    {question:'Дверца со стороны окна?',view:'top'},
    ...Array.from({length:15},(_,i)=>({question:'Какой размер у секции '+(i+1)+'?'})),
  ];
  const result=await tool.execute('call_1',{questions});
  expect(result.terminate).toBe(true);
  expect(result.content).toEqual([{type:'text',text:expect.stringMatching(/ответ/)}]);
  expect(receive).toHaveBeenCalledWith(questions);
  questions[1].options![1]='Другое';
  expect(receive.mock.calls[0][0][1].options).toEqual(['Синий','Серый']);
});

it('отклоняет посторонние ссылки, отсутствующие ракурсы и отменённый запрос до показа вопросов', async () => {
  const receive = vi.fn(async (_input:Questions)=>{});
  const tool=askTool(receive,()=>({imageCount:1,hasModel:false}));
  const q={question:'Какой основной материал?'};
  for (const questions of [
    [], [{question:'   '}], [{...q, options:['  ']}], [{...q, url:'https://example.test/1'}],
    [{...q, imageIndex:-1}], [{...q, imageIndex:1}], [{...q, view:'front'}],
    [{...q, imageIndex:'https://example.test'}], [{...q, view:'<img>'}],
  ]) await expect(tool.execute('call_2',{questions} as {questions:Questions})).rejects.toThrow();
  await expect(tool.execute('call_3',{questions:[q]},AbortSignal.abort())).rejects.toThrow();
  expect(receive).not.toHaveBeenCalled();
});
