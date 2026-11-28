import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { drawingDetail } from '../src/drawing-detail.js';
import { describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import type { StepContext } from '../src/model-steps.js';
import type { WebTurnInput } from '../src/planner.js';
import {
  asksForInformation, describesKitchen, explicitlyTargetedImages, explicitSourceRoles, notesText, readSources, resolveRetry,
  sourceImageContent, sourceImageIndices, restoreKitchenEstimateRequest, isPhotoScaleClarification, isPureEstimateApproval,userBrief, type SourceNote,
} from '../src/reference-context.js';
import { modelError } from '../src/spec.js';

const firstImage = {
  mimeType: 'image/png' as const, name: 'план.png', data: Buffer.from('original plan').toString('base64'),
  source: 'project' as const,
};
const secondImage = {
  mimeType: 'image/jpeg' as const, name: 'отделка.jpg', data: Buffer.from('original finishing').toString('base64'),
  source: 'current' as const,
};
const brief = 'Построй Г-образную кухню по плану. Газовую панель оставь справа от мойки.';
const inputFor = (sessionId: string, input: Partial<WebTurnInput> = {}): WebTurnInput => ({
  text: brief, current: null, history: [], images: [firstImage, secondImage], sessionId, ...input,
});
const user = (text: string) => ({ role: 'user' as const, text });

it('reuses visual facts for a scale clarification without treating a construction change as a measurement', () => {
  expect(isPhotoScaleClarification('2700мм - это расстояние от нижней точки шкафа до верхней точки шкафа. Оба шкафа одной высоты')).toBe(true);
  expect(isPhotoScaleClarification('Высота двери на фото — 2 100 мм.')).toBe(true);
  expect(isPhotoScaleClarification('Высота двери — 2100 мм. Добавь ящик над полкой.')).toBe(false);
});

it('повторно использует исходное назначение фото после разрешения оценить размеры, сохраняя дальнейшие точные поправки',()=>{
  const original='Построй кухню. Изображение №2 — целевой вид.';
  const input=inputFor('only-this-project',{text:'Оцени размеры по фото.',
    images:[firstImage,{...secondImage,source:'project'}].map(image=>({...image,sourceTurnId:'original'})),
    history:[user(original),{role:'assistant',text:'Уточните размеры или разрешите их оценить по фото.'}],
  });
  const effective=restoreKitchenEstimateRequest(input);
  expect(effective.text).toBe(original);
  expect(userBrief(effective)).toBe(original);
  expect(effective.images).toBe(input.images);
  const revised={...input,text:'Оцени размеры по фото, но сделай шесть ящиков.'};
  expect(isPureEstimateApproval(revised.text)).toBe(false);
  expect(restoreKitchenEstimateRequest(revised)).toBe(revised);
  const upload={...input,images:[firstImage,secondImage]};
  expect(restoreKitchenEstimateRequest(upload)).toBe(upload);
});

function received(request: ModelCall) {
  return (request.messages[1] as {
    content: [{ text: string }, { image_url: { url: string } }];
  }).content;
}

function response(patch: Partial<Omit<SourceNote, 'image'>> = {}): ProviderMessage {
  return {
    role: 'assistant',
    tool_calls: [{
      id: 'source', type: 'function',
      function: { name: 'furniture_read_source', arguments: JSON.stringify({
        role: 'layout', subject: 'Кухня', layout: ['Корпуса образуют один ряд'], requirements: [], measured: [], uncertainty: [], ...patch,
      }) },
    }],
  };
}

function context(reply: (request: ModelCall) => ProviderMessage | Promise<ProviderMessage> = () => response()) {
  const call = vi.fn(async (request: ModelCall) => reply(request));
  const ctx: StepContext = { session: 'isolated-fixture', deadline: Date.now() + 5_000, call };
  return { ctx, call };
}

it('в большой партии восстанавливает пропущенный и неоднозначный номера отдельно', async () => {
  const images = Array.from({ length: 20 }, (_, i) => ({ ...firstImage, sourceImageNumber: i + 1,
    data: Buffer.from('drawing ' + i).toString('base64') }));
  const task = inputFor('grouped-semantic-notes', { images });
  const note = JSON.parse(response().tool_calls![0].function.arguments);
  const reread: number[] = [];
  const { ctx, call } = context(request => {
    if (request.forceTool === 'furniture_read_sources') {
      const entries = images.slice(0, 19).map((_, i) => ({ image: i + 1, note: { ...note, subject: 'Источник ' + (i + 1) } }));
      entries.reverse();
      entries.push(entries.find(entry => entry.image === 7)!);
      return { role: 'assistant', tool_calls: [{ id: 'group', type: 'function', function: {
        name: 'furniture_read_sources', arguments: JSON.stringify({ sources: entries }),
      } }] };
    }
    const index = images.findIndex(image => received(request)[1].image_url.url.endsWith(',' + image.data)) + 1;
    reread.push(index);
    return response({ subject: 'Источник ' + index });
  });
  const notes = await readSources(task, ctx);
  expect(call).toHaveBeenCalledTimes(3);
  expect(reread).toEqual([7, 20]);
  expect(notes.map(note => note.subject)).toEqual(images.map((_, i) => 'Источник ' + (i + 1)));
});

it('увеличивает мелкую техническую карточку и сохраняет буквальные пункты и коды', async () => {
  const raw = await sharp({create:{width:320,height:230,channels:3,background:'#ffffff'}}).png().toBuffer();
  const task = inputFor('technical-card-ocr', {text:'Изображение №1 — спецификация.', images:[{
    name:'ТЗ.png', data:raw.toString('base64'), mimeType:'image/png', source:'current', sourceImageNumber:1,
  }]});
  const lines = ['Конструкция','Лицевая панель: H0910 ST20.','Внутри: 6 внутренних полок и 2 штанги.'];
  const {ctx,call}=context(async request => {
    expect(request.forceTool).toBe('furniture_transcribe_card');
    const parts = (request.messages[1] as {content:{image_url:{url:string}}[]}).content;
    const image = Buffer.from(parts[0].image_url.url.split(',')[1], 'base64');
    expect((await sharp(image).metadata()).width).toBeGreaterThan(1000);
    return {role:'assistant',tool_calls:[{id:'card',type:'function',function:{name:'furniture_transcribe_card',arguments:JSON.stringify({lines})}}]};
  });
  expect((await readSources(task,ctx))[0]).toMatchObject({role:'specification',image:1,requirements:lines,transcribed:true});
  expect((await readSources(task,ctx,true))[0].requirements).toEqual(lines);
  expect(call).toHaveBeenCalledTimes(1);
});

it('даёт отдельные увеличенные виды разделённого чертежа и сохраняет общий вид', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="700" height="300"><rect width="700" height="300" fill="white"/>' +
    '<g fill="none" stroke="black" stroke-width="3"><rect x="20" y="40" width="180" height="210"/>' +
    '<rect x="390" y="40" width="265" height="210"/><path d="M110 40v210 M390 130h265"/></g></svg>';
  const raw = await sharp(Buffer.from(svg)).png().toBuffer();
  const detail = await drawingDetail({data:raw.toString('base64'),mimeType:'image/png'});
  expect(detail?.url).toMatch(/^data:image\/png;base64,/u);
  expect(detail?.profiles).toHaveLength(2);
  const info = await sharp(Buffer.from(detail!.url.split(',')[1],'base64')).metadata();
  expect(info.width).toBe(1200);
  expect(info.height).toBeGreaterThan(1800);
  const white = await sharp({create:{width:700,height:300,channels:3,background:'white'}}).png().toBuffer();
  expect(await drawingDetail({data:white.toString('base64'),mimeType:'image/png'})).toBeUndefined();
});

it('сохраняет размерные цепочки целиком, в том числе после двенадцатой подписи', async () => {
  const measured=Array.from({length:36},(_,i)=>({label:'Ширина отсека '+(i+1),mm:100+i}));
  const {ctx}=context(()=>response({measured}));
  const [drawing]=await readSources(inputFor('all-drawing-dimensions',{images:[firstImage]}),ctx);
  expect(drawing.measured).toEqual(measured);
  expect(notesText([drawing])).toContain('Ширина отсека 36 — 135 мм');
});

it('сохраняет назначение из обычной фразы с опущенным словом «фото»', async () => {
  const task = inputFor('three-roles-in-prose', {
    text:'На первом изображении — чертежи, на втором — точная визуализация. На третьем изображении вся информация о материалах и фурнитуре.',
    images:[firstImage,secondImage,{...firstImage,data:'c3BlYw=='}].map((image, i) => ({...image, source:'current', sourceImageNumber:i+1})),
  });
  const {ctx}=context(() => response({role:'other'}));
  expect((await readSources(task,ctx)).map(note => note.role)).toEqual(['layout','appearance','specification']);
});

describe('Ввод и источники мебельного проекта', () => {
  it('распознаёт кириллические вопросы с корректными границами слов', () => {
    for (const text of [
      'Почему шкаф зелёный?', 'Объясните, как крепится полка.', 'Пожалуйста, сколько стоит?',
      'А сколько стоят фасады?', 'Из чего сделана ручка?', 'Пока не проектируй.',
    ]) expect(asksForInformation(text)).toBe(true);
    for (const text of [
      'Почемутон такой', 'Объяснимые детали нужны для заказа.', 'Пересобери полку.',
      'Пока не проектируйся', 'Сколько стоитость в формуле, посчитай.',
    ]) expect(asksForInformation(text)).toBe(false);
  });

  it('отличает цельный гарнитур от отдельной мебели в кухне', () => {
    for (const text of [
      'Угловая кухня по плану с островом', 'Построй в проекте Г-образную кухню.',
      'Спроектируй кухонный гарнитур.', 'Нужен гарнитур для маленькой кухни.',
      'План кухни, мойка слева.', 'Кухня с отдельным столом для кухни.',
    ]) expect(describesKitchen(text)).toBe(true);
    for (const text of [
      'Спроектируй шкаф для кухни.', 'Стол для маленькой угловой кухни с одним ящиком.',
      'Поставь кухонный стол.', 'Нужна полка в кухне.', 'Подвесной шкаф кухни.',
      'Поставь стул на кухню и полку в маленькой кухне.', 'Не кухня, а одна тумба.',
      'Сделай шкаф по фото кухни.',
    ]) expect(describesKitchen(text)).toBe(false);
  });

  it('различает пронумерованный предварительный рендер, выбранную цель и буквальную карточку', () => {
    const text='На двух изображениях — кухня, 1 это рендер, 2 — референс, к которому нужно стремиться, 3 фото — известные характеристики.';
    const input=inputFor('numbered-roles',{text,images:[firstImage,secondImage,firstImage]});
    expect([1,2,3].map(explicitSourceRoles(input))).toEqual(['appearance','appearance','specification']);
    expect(explicitlyTargetedImages(text,3)).toEqual([2]);
    expect(explicitlyTargetedImages('1 — не целевой вид. 6 — целевой вид.',3)).toEqual([]);
    expect(explicitlyTargetedImages('Второй снимок — целевой вид. Второй снимок — техническая карточка.',3)).toEqual([]);
  });

  it('не запрашивает повторный разбор двух явно назначенных видов перед кухонной компоновкой', async()=>{
    const bytes=await sharp({create:{width:120,height:100,channels:3,background:'white'}}).png().toBuffer();
    const images=Array.from({length:3},(_,index)=>({...firstImage,source:'current' as const,
      name:'Источник '+(index+1)+'.png',sourceImageNumber:index+1,data:bytes.toString('base64')}));
    const task=inputFor('declared-kitchen-sources',{images,
      text:'Кухня. 1 это рендер. 2 — целевой вид. 3 фото — известные характеристики.'});
    const {ctx,call}=context(request=>{
      expect(request.forceTool).toBe('furniture_transcribe_card');
      expect(request.recovery).toBeUndefined();
      return {role:'assistant',tool_calls:[{id:'card',type:'function',function:{name:'furniture_transcribe_card',
        arguments:JSON.stringify({lines:['Рамочные фасады нижнего яруса.','4 выдвижных ящика.']})}}]};
    });
    const evidence=await readSources(task,ctx,false,undefined,{compactFacts:true});
    expect(call).toHaveBeenCalledTimes(1);
    expect(evidence.map(note=>[note.image,note.role,note.transcribed])).toEqual(
      [[1,'appearance',undefined],[2,'appearance',undefined],[3,'specification',true]]);
    expect(evidence[1].needsOriginal).toBe(true);
  });

  it('считает явную команду исправления продолжением вопроса', () => {
    expect(asksForInformation('Почему фасады гладкие? Исправь нижний ряд.')).toBe(false);
    expect(asksForInformation('Почему не похоже? Пожалуйста, исправьте по фото.')).toBe(false);
    expect(asksForInformation('Почему не похоже? Сделай как на снимке.')).toBe(false);
    expect(asksForInformation('Почему нельзя просто исправить фасад?')).toBe(true);
    expect(asksForInformation('Почему так? Сначала объясни. Пока не проектируй.')).toBe(true);
  });

  it('берёт каждую исходную картинку ровно для её карточки и отделяет негеометрические числа', async () => {
    const measured = [
      { label: 'Цена', mm: 1900 }, { label: 'Артикул', mm: 4200 },
      { label: 'Температура света', mm: 4000 }, { label: 'Тёплый свет', mm: 3000 },
      { label: '3000 K', mm: 3000 }, { label: 'Количество фасадов', mm: 3 },
      { label: 'Price', mm: 500 }, { label: 'Light temperature', mm: 3500 },
      { label: 'Высота светового проёма', mm: 400 }, { label: 'Длина LED-профиля', mm: 920 },
    ];
    const task = inputFor('source-pictures');
    const { ctx, call } = context((request) => {
      const [description] = received(request);
      return response({
        role: description.text.includes('изображение №1') ? 'layout' : 'specification', measured,
        requirements: ['Свет 3000 K', 'Цена 1900 BYN'],
      });
    });
    const notes = await readSources(task, ctx);
    expect(call).toHaveBeenCalledTimes(2);
    for (const [i, image] of task.images.entries()) {
      const [description, actual] = received(call.mock.calls[i][0]);
      expect(description.text).toContain(brief);
      expect(description.text).toContain('изображение №' + (i + 1) + ' из 2');
      expect(description.text).toContain(image.name);
      expect(actual).toEqual({ type: 'image_url', image_url: { url: 'data:' + image.mimeType + ';base64,' + image.data } });
    }
    expect(notes.map((note) => [note.image, note.role, note.measured.length])).toEqual([
      [1, 'layout', 2], [2, 'specification', 2],
    ]);
    const facts = notesText(notes);
    expect(facts).toContain('Высота светового проёма — 400 мм');
    expect(facts).toContain('Длина LED-профиля — 920 мм');
    expect(facts).toContain('Свет 3000 K');
    expect(facts).toContain('Цена 1900 BYN');
    expect(facts).not.toMatch(/(?:Цена|Артикул|Температура света|Тёплый свет|Количество фасадов)[^\n]*мм/iu);
  });

  it('читает JSON из content и несёт частичный разбор трёх разных источников вместе с их оригиналами', async () => {
    const names = [firstImage, secondImage, { ...secondImage, name: 'техкарта.png', data: 'dGVjaG5pY2Fs' }];
    const images = names.map((image, i) => ({
      ...image, source: 'current' as const, sourceTurnId: 'synthetic-brief', sourceImageNumber: i + 1,
    }));
    const text = 'Фото №1 — размерный план.\nФото №2 — целевой интерьер.\nФото №3 — техническая карта.\nМойку оставь слева от панели.';
    const task = inputFor('three-originals', { text, images });
    const seen: number[] = [];
    const { ctx, call } = context(request => {
      expect(request.forceTool).toBeUndefined();
      const [caption, attachment] = received(request);
      const number = Number(/Сейчас передано изображение №(\d+)/u.exec(caption.text)?.[1]);
      expect(caption.text).toContain('Мойку оставь слева от панели.');
      expect(attachment.image_url.url).toContain(images[number - 1].data);
      const prior = seen.includes(number);
      seen.push(number);
      if (number === 1) return {
        role: 'assistant', tool_calls: [],
        content: '```json\n' + response({ subject: 'План кухни' }).tool_calls![0].function.arguments + '\n```',
      };
      if (number === 2) {
        if (!prior) return { role: 'assistant', tool_calls: [{ id: 'wrong', type: 'function',
          function: { name: 'furniture_apply', arguments: '{"subject":"Заменить все шкафы"}' } }] };
        return { role: 'assistant', tool_calls: [],
          content: JSON.stringify({ role: 'detail', subject: 'Не тот снимок', image: 3 }) };
      }
      return { role: 'assistant', tool_calls: [], content: JSON.stringify({
        name: 'furniture_read_source',
        arguments: { source_role: 'technical-card', title: 'Ведомость материалов',
          specifications: [{ text: 'МДФ под матовой эмалью' }, null, 'Подсветка 3000 K'],
          measurements: [
            { name: 'Ширина острова', value: '1,2', unit: 'm' },
            { label: 'Высота пеналов', mm: '2\u202f400 мм' },
            'Глубина ряда — 60 см',
            { label: 'Цена', mm: 4800 },
            { label: 'Температура света', value: 3000, unit: 'мм' },
            { label: 'Ширина без единиц', value: 600 },
            { label: 'Ширина с конфликтом единиц', value: '900 мм', unit: 'cm' },
          ] },
      }) };
    });
    const notes = await readSources(task, ctx);
    expect(seen).toEqual([1, 2, 2, 3]);
    expect(call).toHaveBeenCalledTimes(4);
    expect(notes.map(({ image, role, needsOriginal }) => [image, role, needsOriginal])).toEqual([
      [1, 'layout', undefined], [2, 'appearance', true], [3, 'specification', true],
    ]);
    expect(notes[1]).toMatchObject({ subject: 'Предмет не подтверждён', layout: [], requirements: [], measured: [] });
    expect(notes[2]).toMatchObject({
      requirements: ['МДФ под матовой эмалью', 'Подсветка 3000 K'],
      measured: [{ label: 'Ширина острова', mm: 1200 }, { label: 'Высота пеналов', mm: 2400 }, { label: 'Глубина ряда', mm: 600 }],
    });
    expect(notesText(notes)).toContain('Карточка неполная.');
    expect(notesText(notes)).not.toContain('Заменить все шкафы');
    expect(sourceImageIndices(task, notes)).toEqual([2, 3]);
    const parts = sourceImageContent(task, notes);
    expect(parts).toEqual([
      { type: 'text', text: expect.stringContaining('изображение №2') },
      { type: 'image_url', image_url: { url: 'data:' + images[1].mimeType + ';base64,' + images[1].data } },
      { type: 'text', text: expect.stringContaining('техническая карточка') },
      { type: 'image_url', image_url: { url: 'data:' + images[2].mimeType + ';base64,' + images[2].data } },
    ]);
    expect(sourceImageIndices(task, notes, note => note.role === 'layout')).toEqual([1, 2, 3]);
  });

  it('сокращает запрос при ограничении контекста и сохраняет исходный файл и номер', async () => {
    const text = 'Фото №20 — размерный план.\n' + 'Поставь мойку справа от окна.';
    const task = inputFor('compact-source-context', {
      text, images: [{ ...firstImage, sourceTurnId: 'past-batch', sourceImageNumber: 20 }],
    });
    let attempts = 0;
    const { ctx, call } = context(request => {
      const [caption, attachment] = received(request);
      expect(caption.text).toContain('В исходной партии это изображение №20.');
      expect(caption.text).toContain('Назначение по сообщению заказчика — схема компоновки.');
      expect(attachment.image_url.url).toBe('data:image/png;base64,' + firstImage.data);
      if (++attempts === 1) {
        expect(caption.text).toContain(text);
        throw modelError('PROVIDER_CONTEXT_LIMIT', 'Размер запроса превысил предел.');
      }
      expect(caption.text).not.toContain('Поставь мойку');
      return response({ subject: 'План ряда' });
    });
    const notes = await readSources(task, ctx);
    expect(call).toHaveBeenCalledTimes(2);
    expect(notes[0]).toMatchObject({ image: 1, role: 'layout', subject: 'План ряда' });
    expect(userBrief(task)).toContain('Поставь мойку справа от окна.');
    expect(sourceImageContent(task, notes, () => true)[0]).toMatchObject({ text: expect.stringContaining('изображение №20') });
  });

  it.each(['PROVIDER_RATE_LIMIT', 'PROVIDER_AUTH'])('сохраняет ошибку провайдера %s', async code => {
    const { ctx, call } = context(() => { throw modelError(code, 'Проверка провайдера не прошла.'); });
    await expect(readSources(inputFor(code), ctx)).rejects.toMatchObject({ code });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('нумерует выбор из 20 снимков и читает байты только тех, которые нужны шагу', async () => {
    const opened: number[] = [];
    const images = Array.from({ length: 20 }, (_, i) => {
      const index = i + 1, bytes = Buffer.from('original-' + index);
      return { mimeType: 'image/png' as const, sourceTurnId: 'large-batch', sourceImageNumber: index,
        name: 'source-' + index + '.png', contentHash: createHash('sha256').update(bytes).digest('hex'),
        get data() { opened.push(index); return bytes.toString('base64'); },
      };
    });
    const task = inputFor('twenty-attachment-slots', { images });
    const original = context();
    const subset = new Set([20, 2]);
    const notes = await readSources(task, original.ctx, false, subset);
    expect(opened).toEqual([2, 20]);
    expect(original.call).toHaveBeenCalledTimes(2);
    expect(notes.map(({ image }) => image)).toEqual([2, 20]);
    expect(received(original.call.mock.calls[1][0])[0].text).toContain('изображение №20 из 20');
    expect(sourceImageIndices(task, notes)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1)
      .filter(number => !subset.has(number)));
    const resumed = context();
    expect((await readSources(task, resumed.ctx, true, subset)).map(({ image }) => image)).toEqual([2, 20]);
    expect(resumed.call).not.toHaveBeenCalled();
    expect(opened).toEqual([2, 20]);
  });

  it('повторно использует полный разбор одинакового файла только без раздельных указаний', async () => {
    const images = [1, 2].map(sourceImageNumber => ({ ...firstImage, sourceTurnId: 'duplicate', sourceImageNumber }));
    const generic = inputFor('same-image-both-slots', { images });
    const once = context();
    expect((await readSources(generic, once.ctx)).map(({ image }) => image)).toEqual([1, 2]);
    expect(once.call).toHaveBeenCalledTimes(1);
    const requested = { ...generic, text: 'Фото №1 — схема.\nФото №2 — деталь.' };
    const deliberate = context();
    const notes = await readSources(requested, deliberate.ctx);
    expect(deliberate.call).toHaveBeenCalledTimes(2);
    expect(notes.map(({ image, role }) => [image, role])).toEqual([[1, 'layout'], [2, 'detail']]);
  });

  it('сохраняет задание и два фото при повторах нескольких неудачных ходов', () => {
    const first = 'Спроектируй кухню. ' + 'Каркас по техническому заданию. '.repeat(60) + 'Мойка строго слева.';
    const repeated = Array.from({ length: 9 }, () => user('Попробуй снова.'));
    const requested = inputFor('source-brief', {
      text: 'Попробуй заново.', history: [user(first), ...repeated, user('На втором фото способ отделки.'), ...repeated],
    });
    const resolved = resolveRetry(requested);
    expect(resolved.text).toBe('На втором фото способ отделки.');
    expect(resolved.images).toEqual([firstImage, secondImage]);
    expect(userBrief(requested)).toBe(first + '\nНа втором фото способ отделки.');
    const noPending = { ...requested, history: [user(first), { role: 'assistant' as const, text: 'Готово.' }] };
    expect(resolveRetry(noPending)).toBe(noPending);
  });
});

describe('Срок и изоляция разбора фото', () => {
  it('пропускает не прошедшую схему карточку и повторно считывает её при возможности', async () => {
    const task = inputFor('source-invalid-card', { images: [firstImage] });
    const bad = context(() => response({ requirements: ['x'.repeat(2100)] }));
    const [partial] = await readSources(task, bad.ctx);
    expect(partial).toMatchObject({ image: 1, needsOriginal: true, requirements: [], layout: ['Корпуса образуют один ряд'] });
    expect(bad.call).toHaveBeenCalledTimes(1);
    const fresh = context(() => response({ subject: 'Валидный план' }));
    expect((await readSources(task, fresh.ctx, true))[0].subject).toBe('Валидный план');
    expect(fresh.call).toHaveBeenCalledTimes(1);
  });

  it('переиспользует только успевшую пройти схему карточку при явном повторе', async () => {
    const task = inputFor('source-partial');
    const first = context((request) => {
      if (received(request)[0].text.includes('№2')) throw Error('Provider stopped');
      return response({ subject: 'План', requirements: ['Сохранить остров'] });
    });
    await expect(readSources(task, first.ctx)).rejects.toThrow('Provider stopped');
    const resumed = context(() => response({ subject: 'Фасад' }));
    const repeat = { ...task, text: 'Попробуй снова', history: [user(task.text)] };
    const notes = await readSources(repeat, resumed.ctx, true);
    expect(notes.map((note) => [note.image, note.subject])).toEqual([[1, 'План'], [2, 'Фасад']]);
    expect(resumed.call).toHaveBeenCalledTimes(1);
    expect(received(resumed.call.mock.calls[0][0])[0].text).toContain('№2');
    notes[0].requirements.push('Временное изменение вызывающего кода');
    const cached = context();
    expect((await readSources(repeat, cached.ctx, true))[0].requirements).toEqual(['Сохранить остров']);
    expect(cached.call).not.toHaveBeenCalled();
    await readSources(task, cached.ctx);
    expect(cached.call).toHaveBeenCalledTimes(2);
  });

  it('не смешивает проекты, модели, изменённый brief, новый снимок и другой порядок', async () => {
    const task = inputFor('source-isolation');
    const saved = context();
    await readSources(task, saved.ctx);
    const sameDefault = context();
    await readSources({ ...task, modelId: 'opencode-go/glm-5.3-flash' }, sameDefault.ctx, true);
    expect(sameDefault.call).not.toHaveBeenCalled();
    for (const changed of [
      { ...task, sessionId: 'another-project' },
      { ...task, modelId: 'opencode/other-model' },
      { ...task, text: brief + ' Цвет синий.' },
      { ...task, images: [firstImage, { ...secondImage, data: Buffer.from('new image').toString('base64') }] },
      { ...task, images: [secondImage, firstImage] },
    ]) {
      const fresh = context();
      await readSources(changed, fresh.ctx, true);
      expect(fresh.call).toHaveBeenCalledTimes(2);
    }
  });

  it('перечитывает по окончании TTL и вытесняет самые старые карточки сверх границы', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const seed = context();
    try {
      const withOne = (project: string) => inputFor(project, { images: [firstImage] });
      await readSources(withOne('source-expiry'), seed.ctx);
      clock.mockReturnValue(now + 60 * 60_000 + 1);
      const expired = context();
      await readSources(withOne('source-expiry'), expired.ctx, true);
      expect(expired.call).toHaveBeenCalledTimes(1);
      for (let i = 0; i <= 64; i++) await readSources(withOne('shelf-note-' + i), seed.ctx);
      const newest = context(), oldest = context();
      await readSources(withOne('shelf-note-64'), newest.ctx, true);
      await readSources(withOne('shelf-note-0'), oldest.ctx, true);
      expect(newest.call).not.toHaveBeenCalled();
      expect(oldest.call).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });
});
