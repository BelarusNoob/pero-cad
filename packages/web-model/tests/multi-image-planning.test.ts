import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { planWebTurn, type WebTurnInput } from '../src/planner.js';
import { compileScene } from '../src/scene.js';
import { compileWebModel } from '../src/index.js';
import { providerRequestTooLarge } from '../src/model-limit.js';
import { webSpecSchema } from '../src/spec.js';
import { appearanceTargets } from '../src/appearance-review.js';

type Part =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };
type RequestBody = {
  tools: { function: { name: string; parameters?: { properties?: Record<string, unknown> } } }[];
  messages: { role: string; content: string | Part[] }[];
};

const images: WebTurnInput['images'] = [
  { name: 'drawing.png', mimeType: 'image/png', data: 'ZHJhd2luZw==' },
  { name: 'finish.jpg', mimeType: 'image/jpeg', data: 'ZmluaXNo' },
  { name: 'dimensions.png', mimeType: 'image/png', data: 'ZGltZW5zaW9ucw==' },
  { name: 'additional.png', mimeType: 'image/png', data: 'YWRkaXRpb25hbA==' },
];
const urls = images.map(image => 'data:' + image.mimeType + ';base64,' + image.data);
const expected = [urls[0], urls[1], urls[3]];
const source = (role: 'layout' | 'appearance' | 'specification', requirements: string[]) => ({
  role, subject: 'Изделие по вложению', layout: [],
  requirements, measured: [], uncertainty: [],
});
const reference = {
  subject: 'Прямоугольный шкаф',
  mounting: 'floor',
  coverage: 'single-full',
  drawers: 0,
  doors: 2,
  drawerArrangement: 'unclear',
  frontMachining: 'none',
  ringsPerFront: null,
  handles: 'none',
  carcass: 'laminated-board',
  front: 'unclear',
  hardware: [],
  observations: [],
  allowScaleEstimate: true,
  wantsDesign: true,
};
it('считает явное точное фото целевым даже при карточке компоновки, исключая размерный чертёж', () => {
  const layout = { ...source('layout', []), image: 1 } as const;
  expect(appearanceTargets({ text: 'Сделай точно как на фото.', images: [images[1]] }, [layout])).toEqual([1]);
  expect(appearanceTargets({ text: 'Сделай точно по размерному чертежу.', images: [images[0]] }, [layout])).toEqual([]);
});
const cabinet = {
  id: 'cabinet', name: 'Шкаф', width: 600, height: 720, depth: 400,
  bottomAboveFloor: 0, drawerCount: 0, drawerLayout: 'stacked', doors: 2, shelves: 1,
  bodyMaterialId: 'board-white', frontMaterialId: 'front-sage',
};

function originalUrls(request: RequestBody) {
  return request.messages.flatMap(message =>
    Array.isArray(message.content)
      ? message.content.flatMap(part => part.type === 'image_url' ? [part.image_url.url] : [])
      : []);
}

function completed(name: string, args: unknown) {
  return Response.json({ choices: [{
    finish_reason: 'tool_calls',
    message: { role: 'assistant', tool_calls: [{ id: 'fixture', type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] },
  }] });
}

function compared(body: RequestBody, differences: unknown[] = []) {
  if (Object.hasOwn(body.tools[0].function.parameters?.properties ?? {}, 'comparison'))
    return completed('furniture_compare_geometry', { comparison: 'compared', differences });
  const indices = [...new Set([...JSON.stringify(body.messages).matchAll(/Целевое изображение №(\d+)/gu)]
    .map(match => Number(match[1])))];
  return completed('furniture_compare_geometry', { views: indices.map(image => ({ image, comparison: 'compared', differences })) });
}

function sourceReply(name: string, body: RequestBody) {
  // A corrupt first pass remains confined to the source being read.
  const ids = originalUrls(body);
  expect(ids).toHaveLength(1);
  const index = urls.indexOf(ids[0]);
  switch (index) {
    case 0: return completed(name, source('layout', ['Разметка корпуса на чертеже']));
    case 1: return completed(name, source('appearance', ['Матовые зелёные фасады']));
    case 2: return completed(name, source('specification', ['Глубина корпуса 400 мм']));
    case 3: return completed(name, { malformed: true });
    default: throw Error('Неожиданное вложение');
  }
}

function mockProvider(answer: (name: string, body: RequestBody) => Response, review = compared) {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'fixture');
  const recorded: { name: string; body: RequestBody }[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, options: RequestInit) => {
    const body: RequestBody = JSON.parse(String(options.body));
    const name = body.tools[0].function.name;
    recorded.push({ name, body });
    return name === 'furniture_compare_geometry' ? review(body) : answer(name, body);
  });
  return recorded;
}

vi.mock('../src/reference-preview.js', () => ({
  makeReviewImage: async (scene: ReturnType<typeof compileScene>) =>
    Buffer.from(JSON.stringify(scene.panels.filter(panel => panel.role === 'front').map(panel => panel.materialId))),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('передаёт чертёж, внешний вид и непрочитанный исходник в инспекцию и реальную сборку шкафа', async () => {
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_source') return sourceReply(name, body);
    if (name === 'furniture_read_reference') return completed(name, reference);
    if (name === 'furniture_build_casework') return completed(name, cabinet);
    throw Error('Неожиданный этап ' + name);
  });
  const result = await planWebTurn({ text: 'Спроектируй шкаф по четырём вложениям.',
    current: null, history: [], images });
  if (result.kind !== 'propose') throw Error(result.text);
  expect(compileScene(result.spec).panels.filter(panel => panel.role === 'front')).toHaveLength(2);

  const toolCalls = recorded.filter(call => call.name !== 'furniture_read_source');
  expect(toolCalls.map(call => call.name)).toEqual(['furniture_read_reference', 'furniture_build_casework', 'furniture_compare_geometry']);
  for (const { body } of toolCalls.slice(0, 2)) {
    expect(originalUrls(body)).toEqual(expected);
    const contents = JSON.stringify(body.messages);
    expect(contents).toContain('Глубина корпуса 400 мм');
    expect(contents).toContain('drawing.png');
    expect(contents).toContain('finish.jpg');
    expect(contents).toContain('additional.png');
  }
  expect(originalUrls(toolCalls[2].body).filter(url => urls.includes(url))).toEqual([urls[1]]);
  expect(toolCalls[2].body.tools[0].function.parameters?.properties).toHaveProperty('comparison');
  expect(toolCalls[2].body.tools[0].function.parameters?.properties).not.toHaveProperty('views');
  expect(originalUrls(toolCalls[2].body)).toHaveLength(2);
});

it('при неверном покрытии группового ответа связывает одиночные вердикты с реально отправленными оригиналами', async () => {
  const targets: string[][] = [];
  const originals = [images[0], images[1], images[3]];
  mockProvider((name, body) => {
    if (name === 'furniture_read_source') {
      const [attached] = originalUrls(body);
      return completed(name, attached === urls[0] ? source('layout', ['Размеры корпуса']) : source('appearance', ['Отделка фасада']));
    }
    if (name === 'furniture_read_reference') return completed(name, reference);
    if (name === 'furniture_build_casework') return completed(name, cabinet);
    throw Error('Неожиданный этап ' + name);
  }, body => {
    const files = originalUrls(body).filter(url => urls.includes(url));
    targets.push(files);
    const properties = body.tools[0].function.parameters?.properties;
    if (files.length > 1) {
      expect(properties).toHaveProperty('views');
      return completed('furniture_compare_geometry', { views: [2, 2].map(image => ({ image, comparison: 'compared', differences: [] })) });
    }
    expect(properties).toHaveProperty('comparison');
    expect(properties).not.toHaveProperty('views');
    return completed('furniture_compare_geometry', { comparison: 'compared', differences: [] });
  });
  expect((await planWebTurn({ text: 'Спроектируй шкаф по вложениям.', current: null, history: [], images: originals })).kind).toBe('propose');
  expect(targets).toEqual([[urls[1], urls[3]], [urls[1]], [urls[3]]]);
});

it('правит некухонную модель по целевому виду и сравнивает новый CAD-кадр перед публикацией', async () => {
  const rasters: string[] = [];
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_source') return sourceReply(name, body);
    if (name === 'furniture_read_reference') return completed(name, reference);
    if (name === 'furniture_build_casework') return completed(name, { ...cabinet, frontMaterialId: 'front-graphite' });
    if (name === 'furniture_edit_objects') {
      expect(JSON.stringify(body.messages)).toContain('На CAD тёмные фасады вместо зелёных');
      return completed(name, { operations: [
        { action: 'setParameters', target: { kind: 'module', id: cabinet.id }, params: { frontMaterial: 'front-sage' } },
      ] });
    }
    throw Error('Неожиданный этап ' + name);
  }, body => {
    const attachments = originalUrls(body);
    expect(attachments.filter(url => urls.includes(url))).toEqual([urls[1]]);
    rasters.push(Buffer.from(attachments.at(-1)!.split(',')[1], 'base64').toString());
    return compared(body, rasters.length === 1 ? [{ feature: 'material',
      observation: 'На CAD тёмные фасады вместо зелёных', correction: 'Измени материал фасадов шкафа на front-sage' }] : []);
  });
  const result = await planWebTurn({ text: 'Спроектируй шкаф 600×720×400. Фасады точно как на фото.',
    current: null, history: [], images: images.slice(0, 2) });
  if (result.kind !== 'propose') throw Error(result.text);
  expect(rasters).toEqual(['["front-graphite","front-graphite"]', '["front-sage","front-sage"]']);
  expect(recorded.slice(-3).map(call => call.name)).toEqual(['furniture_compare_geometry', 'furniture_edit_objects', 'furniture_compare_geometry']);
  expect(compileScene(result.spec).panels.filter(panel => panel.role === 'front').map(panel => panel.materialId))
    .toEqual(['front-sage', 'front-sage']);
});

it.each(['unreadable', 'provider'])('обязательная сверка одного фото не публикует результат при %s', async problem => {
  const recorded = mockProvider(name => {
    if (name === 'furniture_read_reference') return completed(name, reference);
    if (name === 'furniture_build_casework') return completed(name, cabinet);
    throw Error('Неожиданный этап ' + name);
  }, body => {
    expect(originalUrls(body)).toHaveLength(2);
    expect(originalUrls(body)[0]).toBe(urls[1]);
    expect(JSON.stringify(body.messages)).toContain('Целевое изображение №1');
    return problem === 'provider' ? new Response('Service unavailable', { status: 503 }) :
      completed('furniture_compare_geometry', { comparison: 'unreadable', differences: [] });
  });
  await expect(planWebTurn({ text: 'Сделай шкаф точно как на фото.', current: null, history: [], images: [images[1]] }))
    .rejects.toMatchObject({ code: problem === 'provider' ? 'PROVIDER_UNAVAILABLE' : 'MODEL_INVALID' });
  expect(recorded.filter(call => call.name === 'furniture_build_casework')).toHaveLength(1);
  expect(recorded.some(call => call.name === 'furniture_edit_objects')).toBe(false);
});

it('сверяет текущую модель с явным целевым фото даже после CAD-операции без изменений', async () => {
  const current = webSpecSchema.parse({ version: 1, name: 'Шкаф', modules: [
    { id: cabinet.id, name: cabinet.name, width: 600, height: 720, depth: 400, doors: 2, frontMaterial: 'front-sage' },
  ] });
  const recorded = mockProvider((name, body) => {
    if (body.tools.some(tool => tool.function.name === 'furniture_edit_objects')) return completed('furniture_edit_objects', {
      operations: [{ action: 'setParameters', target: { kind: 'module', id: cabinet.id }, params: { frontMaterial: 'front-sage' } }],
    });
    throw Error('Неожиданный этап ' + name);
  });
  const result = await planWebTurn({ text: 'Исправь шкаф, чтобы он был как на новом фото.', current, history: [], images: [images[1]] });
  expect(result.kind).toBe('answer');
  expect(recorded).toHaveLength(2);
  expect(recorded[0].body.tools.some(tool => tool.function.name === 'furniture_edit_objects')).toBe(true);
  expect(recorded[1].name).toBe('furniture_compare_geometry');
  expect(originalUrls(recorded[1].body)[0]).toBe(urls[1]);
});

it('продолжает настоящее построение по файлам, если необязательная сводная карточка дважды не прошла схему', async () => {
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_source') return sourceReply(name, body);
    if (name === 'furniture_read_reference') return completed(name, { subject:'Шкаф' });
    if (name === 'furniture_build_casework') return completed(name, cabinet);
    throw Error('Неожиданный этап ' + name);
  });
  const result = await planWebTurn({ text:'Спроектируй шкаф по чертежу и фото.', current:null, history:[], images:images.slice(0,2) });
  expect(result.kind).toBe('propose');
  expect(recorded.filter(step => step.name === 'furniture_read_reference')).toHaveLength(2);
  expect(originalUrls(recorded.find(call => call.name === 'furniture_build_casework')!.body)).toEqual(urls.slice(0,2));
});

it('восстанавливает multimodal-вход при разборе снимка после ограничения длины', async () => {
  let reads = 0;
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_reference') {
      if (++reads === 1) return Response.json({
        choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '' } }],
      });
      return completed(name, reference);
    }
    if (name === 'furniture_read_source') return sourceReply(name, body);
    if (name === 'furniture_build_casework') return completed(name, cabinet);
    throw Error('Неожиданный этап ' + name);
  });
  const result = await planWebTurn({ text: 'Спроектируй шкаф по чертежу.',
    current: null, history: [], images: [images[0]] });
  expect(result.kind).toBe('propose');
  expect(recorded.map(({ name, body }) => [name, originalUrls(body)])).toEqual([
    ['furniture_read_reference', [urls[0]]],
    ['furniture_read_source', [urls[0]]],
    ['furniture_read_reference', [urls[0]]],
    ['furniture_build_casework', [urls[0]]],
  ]);
});

it('передаёт геометрию, внешний вид и непрочитанную карточку кухонной компоновке без рассылки по рядам', async () => {
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_source') return sourceReply(name, body);
    if (name === 'furniture_kitchen_overview') return completed(name, {
      name: 'Прямая кухня',
      plans: [{ id: 'wall', name: 'Нижний ряд', kind: 'lower', length: 600, height: 900, depth: 600,
        placement: { type: 'wall', wall: 'back' }, purpose: 'Нижняя тумба' }],
    });
    if (name === 'furniture_kitchen_run') return completed(name, {
      runId: 'wall', modules: [{ id: 'box', name: 'Тумба', kind: 'doors', width: 600 }],
    });
    if (name === 'furniture_check_kitchen') return completed(name, { views: [{ image: 2, comparison: 'compared' }], checks: [] });
    throw Error('Неожиданный этап ' + name);
  });
  const result = await planWebTurn({ text: 'Спроектируй кухню с одним нижним рядом по вложениям.',
    current: null, history: [], images });
  if (result.kind !== 'propose') throw Error(result.text);
  expect(compileScene(result.spec).panels.some(panel => panel.role === 'front')).toBe(true);

  const toolCalls = recorded.filter(call => call.name !== 'furniture_read_source');
  expect(toolCalls.map(call => call.name)).toEqual([
    'furniture_kitchen_overview', 'furniture_kitchen_run', 'furniture_check_kitchen',
  ]);
  expect(originalUrls(toolCalls[0].body)).toEqual(expected);
  expect(JSON.stringify(toolCalls[0].body.messages)).toContain('Глубина корпуса 400 мм');
  expect(originalUrls(toolCalls[1].body)).toEqual([]);
});

it.each([false, true])('после исправления одного кухонного ряда снова сверяет его вид (расхождение сохраняется: %s)', async unmatched => {
  const projected: string[] = [];
  let builtRows = 0;
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_source') return sourceReply(name, body);
    if (name === 'furniture_kitchen_overview') return completed(name, {
      name: 'Нижняя кухня', plans: [{ id: 'wall', name: 'Нижний ряд', kind: 'lower', length: 600, height: 900, depth: 600,
        placement: { type: 'wall', wall: 'back' }, purpose: 'Нижняя тумба' }],
    });
    if (name === 'furniture_kitchen_run') {
      builtRows++;
      if (builtRows === 2) expect(JSON.stringify(body.messages)).toContain('Фасады должны быть зелёными');
      return completed(name, { runId: 'wall', modules: [{ id: 'box', name: 'Тумба', kind: 'doors', width: 600,
        finishes: { frontMaterial: builtRows === 1 ? 'front-graphite' : 'front-sage' } }] });
    }
    if (name === 'furniture_check_kitchen') {
      expect(originalUrls(body).filter(url => urls.includes(url))).toEqual([urls[1]]);
      expect(originalUrls(body)).toHaveLength(2);
      expect(body.tools[0].function.parameters?.properties).toHaveProperty('comparison');
      expect(body.tools[0].function.parameters?.properties).not.toHaveProperty('views');
      projected.push(Buffer.from(originalUrls(body).at(-1)!.split(',')[1], 'base64').toString());
      return completed(name, { comparison: 'compared',
        checks: projected.length === 1 || unmatched
          ? [{ runId: 'wall', scope: 'row', instruction: 'Фасады должны быть зелёными' }] : [],
      });
    }
    throw Error('Неожиданный этап ' + name);
  });
  const turn = planWebTurn({ text: 'Спроектируй кухню с одним нижним рядом и видом со второго снимка.',
    current: null, history: [], images: images.slice(0, 2) });
  if (unmatched) await expect(turn).rejects.toThrow(/сохранилось видимое расхождение/);
  else {
    const result = await turn;
    expect(result.kind).toBe('propose');
  }
  expect(recorded.slice(-3).map(call => call.name)).toEqual(['furniture_check_kitchen', 'furniture_kitchen_run', 'furniture_check_kitchen']);
  expect(projected).toEqual(['["front-graphite"]', '["front-sage"]']);
});

it('для кухни по размерному чертежу оставляет геометрическую проверку без сравнения внешнего вида', async () => {
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_source') return sourceReply(name, body);
    if (name === 'furniture_kitchen_overview') return completed(name, {
      name: 'Тумба', plans: [{ id: 'run', name: 'Ряд', kind: 'lower', length: 600, height: 900, depth: 600,
        placement: { type: 'wall', wall: 'back' }, purpose: 'Проверенные размеры' }],
    });
    if (name === 'furniture_kitchen_run') return completed(name, {
      runId: 'run', modules: [{ id: 'case', name: 'Тумба', kind: 'doors', width: 600 }],
    });
    throw Error('Неожиданный этап ' + name);
  });
  expect((await planWebTurn({ text: 'Спроектируй кухню по размерному чертежу.', current: null, history: [], images: [images[0]] })).kind)
    .toBe('propose');
  expect(recorded.map(call => call.name)).toEqual(['furniture_read_source', 'furniture_kitchen_overview', 'furniture_kitchen_run']);
});

function numberedFixtures(declaredBytes?: number) {
  const opened: number[] = [];
  const bodies: string[] = [];
  const photos = Array.from({ length: 20 }, (_, index) => {
    const number = index + 1;
    const bytes = Buffer.from('Test fixture ' + number);
    const data = bytes.toString('base64');
    bodies.push('data:image/png;base64,' + data);
    return {
      name: 'view-' + number + '.png',
      mimeType: 'image/png' as const,
      byteLength: declaredBytes ?? bytes.length,
      contentHash: createHash('sha256').update(bytes).digest('hex'),
      get data() {
        opened.push(number);
        return data;
      },
    };
  });
  return { photos, bodies, opened };
}

it('передаёт все 20 изображений и принимает область из №20 в реальном CAD-инструменте', async () => {
  const { photos, bodies } = numberedFixtures();
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_sources') return completed(name, {
      sources: bodies.map((_, index) => ({
        image: index + 1, note: source('appearance', ['Фасад виден на снимке ' + (index + 1)]),
      })),
    });
    if (name === 'furniture_read_source') {
      const number = bodies.indexOf(originalUrls(body)[0]) + 1;
      expect(number).toBeGreaterThan(0);
      return completed(name, source('appearance', ['Фасад виден на снимке ' + number]));
    }
    if (name === 'furniture_read_reference') return completed(name, {
      ...reference, detailRegions: [{ image: 20, box: [0, 0, 1000, 1000] }],
    });
    if (name === 'furniture_build_casework') return completed(name, cabinet);
    throw Error('Неожиданный этап ' + name);
  });
  const result = await planWebTurn({ text: 'Построй шкаф по этим изображениям.',
    current: null, history: [], images: photos, sessionId: 'twenty-light-views' });
  if (result.kind !== 'propose') throw Error(result.text);
  expect(compileScene(result.spec).panels.filter(panel => panel.role === 'front')).toHaveLength(2);
  const reads = recorded.filter(call => call.name === 'furniture_read_source' || call.name === 'furniture_read_sources');
  expect(reads.flatMap(call => originalUrls(call.body))).toEqual(bodies);
  const actual = recorded.filter(call => !reads.includes(call) && call.name !== 'furniture_compare_geometry');
  expect(actual.map(call => call.name)).toEqual(['furniture_read_reference', 'furniture_build_casework']);
  for (const { body } of actual) expect(originalUrls(body)).toEqual(bodies);
  expect(recorded.filter(call => call.name === 'furniture_compare_geometry')
    .flatMap(call => originalUrls(call.body).filter(value => bodies.includes(value)))).toEqual(bodies);
});

it('после HTTP 422 дочитывает только неразобранный №20 и повторяет реальный CAD-запрос компактно', async () => {
  const { photos, bodies } = numberedFixtures();
  let capped = false;
  const reread: number[] = [];
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_sources') return completed(name, {
      sources: bodies.slice(0, -1).map((_, index) => ({
        image: index + 1, note: source('appearance', ['Проверенные признаки источника ' + (index + 1)]),
      })),
    });
    if (name === 'furniture_read_source') {
      const number = bodies.indexOf(originalUrls(body)[0]) + 1;
      if (capped) reread.push(number);
      if (!capped && number === 20) return completed(name, { malformed: true });
      return completed(name, source('appearance', ['Проверенные признаки источника ' + number]));
    }
    if (name === 'furniture_read_reference') return completed(name, reference);
    if (name === 'furniture_build_casework') {
      if (!capped) {
        capped = true;
        return Response.json({ error: { message: 'This provider accepts at most 8 images per request.' } },
          { status: 422 });
      }
      expect(JSON.stringify(body.messages)).toContain('Проверенные признаки источника 20');
      return completed(name, cabinet);
    }
    throw Error('Неожиданный этап ' + name);
  });
  const result = await planWebTurn({ text: 'Построй шкаф по данным вложениям.',
    current: null, history: [], images: photos, sessionId: 'twenty-over-provider-limit' });
  expect(result.kind).toBe('propose');
  expect(reread).toEqual([20]);
  const construction = recorded.filter(call => call.name === 'furniture_build_casework');
  expect(construction.map(call => originalUrls(call.body))).toEqual([bodies, []]);
});

it('не материализует большую партию целиком, когда storage сообщает длины заранее', async () => {
  const { photos, bodies, opened } = numberedFixtures(8 * 1024 * 1024);
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_source') {
      expect(originalUrls(body)).toHaveLength(1);
      const number = bodies.indexOf(originalUrls(body)[0]) + 1;
      return completed(name, source('appearance', ['Прочитан источник ' + number]));
    }
    if (name === 'furniture_read_reference') return completed(name, reference);
    if (name === 'furniture_build_casework') return completed(name, cabinet);
    throw Error('Неожиданный этап ' + name);
  });
  const result = await planWebTurn({ text: 'Построй шкаф по данным вложениям.',
    current: null, history: [], images: photos, sessionId: 'twenty-lazy-large-views' });
  expect(result.kind).toBe('propose');
  const all = photos.map((_, index) => index + 1);
  expect(opened).toEqual([...all, ...all]);
  const toolCalls = recorded.filter(call => !['furniture_read_source', 'furniture_compare_geometry'].includes(call.name));
  for (const { body } of toolCalls) {
    expect(originalUrls(body)).toEqual([]);
    expect(JSON.stringify(body.messages)).toContain('Прочитан источник 20');
  }
  expect(recorded.filter(call => call.name === 'furniture_compare_geometry')
    .flatMap(call => originalUrls(call.body).filter(value => bodies.includes(value)))).toEqual(bodies);
});

it('различает реальный размер запроса и обычную ошибку входных данных', () => {
  expect(providerRequestTooLarge(413, undefined)).toBe(true);
  expect(providerRequestTooLarge(400, 'Too many images.')).toBe(true);
  expect(providerRequestTooLarge(422, { error: { code: 'too_many_images' } })).toBe(true);
  expect(providerRequestTooLarge(400, { error: { message: 'Invalid image format' } })).toBe(false);
  expect(providerRequestTooLarge(401, 'Too many images')).toBe(false);
});

it('оставляет явно заказанный один шкаф обычному конструктору даже на фото всей прихожей', async () => {
  const recorded = mockProvider((name, body) => {
    if (name === 'furniture_read_source') return completed(name,
      source('layout', ['Прихожая: два отдельных шкафа, отдельно зеркало']));
    if (name === 'furniture_read_reference') return completed(name, {
      ...reference, subject: 'Ансамбль прихожей', coverage: 'ensemble',
    });
    if (name === 'furniture_build_casework') {
      expect(body.tools.some(tool => tool.function.name === 'furniture_layout_storage')).toBe(false);
      return completed(name, cabinet);
    }
    throw Error('Неожиданный этап ' + name);
  });
  const result = await planWebTurn({ text: 'Спроектируй один шкаф для прихожей по вложениям.',
    current: null, history: [], images: images.slice(0, 2) });
  if (result.kind !== 'propose') throw Error(result.text);
  expect(result.spec.modules).toHaveLength(1);
  expect(recorded.at(-1)?.name).toBe('furniture_build_casework');
});

it.each(['source-cards', 'aggregate-reference'])(
  'собирает подтверждённую прихожую отдельными блоками и исправляет только число полок (%s)',
  async (evidence) => {
    const blocks: string[] = [];
    const recorded = mockProvider((name, body) => {
      if (name === 'furniture_read_source') {
        const picture = urls.indexOf(originalUrls(body)[0]);
        if (picture === 0) return completed(name, source('layout', [
          evidence === 'source-cards'
            ? 'Прихожая: два отдельных корпуса, один из них открытый'
            : 'Два вида мебели на чертеже',
        ]));
        if (picture === 1) return completed(name, source('appearance', ['Матовые фасады закрытого блока']));
        return completed(name, source('specification', ['Всего 2 внутренних полки.']));
      }
      if (name === 'furniture_read_reference')
        return completed(name, { ...reference, subject: 'Ансамбль прихожей', coverage: 'ensemble' });
      expect(body.tools.map(tool => tool.function.name)).toEqual([name]);
      if (name === 'furniture_layout_storage') {
        expect(originalUrls(body)).toEqual(urls.slice(0, 3));
        expect(JSON.stringify(body.messages)).not.toContain('furniture_edit_selection');
        const inventory = { shelves: 0, rods: 0, drawers: 0, flaps: 0, mirrors: 0 };
        return completed(name, {
          name: 'Прихожая',
          blocks: [
            { id: 'l', name: 'Закрытый шкаф', x: 0, y: 0, z: 0, width: 700, height: 1800, depth: 500,
              purpose: 'Закрытое хранение', inventory: { ...inventory, shelves: 2 }, imageNumbers: [1, 2] },
            { id: 'r', name: 'Открытый корпус', x: 700, y: 0, z: 0, width: 500, height: 1800, depth: 500,
              purpose: 'Открытое хранение', inventory, imageNumbers: [1] },
          ],
        });
      }
      if (name === 'furniture_define_storage_block') {
        const prompt = body.messages.filter(message => message.role === 'user').flatMap(message =>
          typeof message.content === 'string' ? [message.content] :
            message.content.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n');
        const prefix = 'Блок (зафиксированная компоновка): ';
        const row = prompt.split('\n').find(line => line.startsWith(prefix));
        if (!row) throw Error('Нет идентификатора блока в запросе');
        const block = JSON.parse(row.slice(prefix.length)) as { id: string; width: number };
        blocks.push(block.id);
        const left = block.id === 'l';
        return completed(name, {
          bays: [{ id: 'one', name: 'Отсек', width: block.width,
            zones: [{ id: 'body', name: 'Зона хранения', height: 1800, shelves: left ? 2 : 1,
              ...(left ? { front: { kind: 'doors', count: 2 } } : {}) }] }],
        });
      }
      if (name === 'furniture_adjust_storage') {
        expect(originalUrls(body)).toEqual([]);
        expect(JSON.stringify(body.messages)).toContain('внутренних полок по карточке 2, в конструкции 3');
        return completed(name, {
          changes: [{ action: 'set', path: ['blocks', 1, 'bays', 0, 'zones', 0, 'shelves'], value: 0 }],
        });
      }
      if (name === 'furniture_review_storage') return completed(name, {comparison:'compared',issues:[]});
      throw Error('Неожиданный этап ' + name);
    });
    const result = await planWebTurn({ text: 'Сделай по картинкам.',
      current: null, history: [], images: images.slice(0, 3) });
    if (result.kind !== 'propose') throw Error(result.text);
    const { scene, estimate, glb } = compileWebModel(result.spec);
    expect(scene.bounds.max[0] - scene.bounds.min[0]).toBeCloseTo(1200);
    expect(scene.panels.filter(panel => panel.role === 'front')).toHaveLength(2);
    expect(scene.panels.filter(panel => panel.role === 'shelf')).toHaveLength(2);
    expect(estimate.partCount).toBe(scene.panels.length + (scene.solids?.length ?? 0));
    expect(estimate.boardAreaM2).toBeGreaterThan(0);
    expect(glb.toString('ascii', 0, 4)).toBe('glTF');
    expect(blocks.sort()).toEqual(['l', 'r']);
    expect(recorded.map(call => call.name)).toEqual([
      'furniture_read_source', 'furniture_read_source', 'furniture_read_source',
      ...(evidence === 'aggregate-reference' ? ['furniture_read_reference'] : []),
      'furniture_layout_storage', 'furniture_define_storage_block', 'furniture_define_storage_block',
      'furniture_adjust_storage','furniture_review_storage',
    ]);
  },
);

it('оставляет вопрос о составной прихожей информационному маршруту', async () => {
  const recorded = mockProvider((_name, body) => {
    expect(body.tools.some(tool => tool.function.name === 'furniture_layout_storage')).toBe(false);
    return completed('furniture_answer', { text: 'Две отдельные зоны хранения.' });
  });
  const result = await planWebTurn({ text: 'Сколько шкафов в прихожей с двумя отдельными корпусами?',
    current: null, images: [], history: [] });
  expect(result.kind).toBe('answer');
  expect(recorded).toHaveLength(1);
});
