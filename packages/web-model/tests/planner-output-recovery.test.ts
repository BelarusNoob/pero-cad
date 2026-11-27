import { afterEach, expect, it, vi } from 'vitest';
import { planWebTurn } from '../src/planner.js';
import { createStepContext, furnitureTool } from '../src/model-steps.js';
import { compileScene } from '../src/scene.js';
import { z } from 'zod';

vi.mock('../src/reference-detail.js', () => ({
  detailViews: async () => [{ caption: 'Участок фасада', data: Buffer.from('CAD') }],
}));
vi.mock('../src/reference-preview.js', () => ({ makeReviewImage: async () => Buffer.from('CAD') }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('строит обычные ящики прямо из ведомости и сохраняет комплектующие без выдуманного закупочного артикула', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, opts: RequestInit) => {
    const p: Wire = JSON.parse(String(opts.body)),
      n = p.tools[0].function.name;
    calls.push(n);
    if (n === 'furniture_kitchen_overview')
      return completed(n, {
        name: 'Прямая кухня',
        plans: [
          {
            id: 'wall',
            name: 'Нижний ряд',
            kind: 'lower',
            origin: [0, 0, 0],
            yaw: 0,
            length: 1600,
            height: 900,
            depth: 600,
            purpose: 'корпуса у стены',
          },
        ],
      });
    if (n === 'furniture_kitchen_slots')
      return completed(n, {
        runId: 'wall',
        slots: [
          {
            id: 'one',
            name: 'Тумба с ящиками',
            width: 400,
            form: 'standard',
            kind: 'drawers',
            drawers: 2,
            purpose: 'два ящика',
            front: 'frame',
            overlayPull: true,
            hardware: [{ name: 'Направляющие', sku: 'UNSOURCED-ONLY-123', quantity: 2 }],
          },
          {
            id: 'two',
            name: 'Вторая тумба',
            width: 600,
            form: 'standard',
            kind: 'drawers',
            drawers: 2,
            purpose: 'два ящика',
          },
          {
            id: 'three',
            name: 'Шкаф для посуды',
            width: 600,
            form: 'standard',
            kind: 'doors',
            doors: 2,
            purpose: 'две створки',
          },
        ],
      });
    throw Error('Лишний вызов ' + n);
  });
  const r = await planWebTurn({
    text: 'Спроектируй кухню с четырьмя ящиками.',
    images: [],
    current: null,
    history: [],
  });
  if (r.kind !== 'propose') throw Error(r.text);
  expect(calls).toEqual(['furniture_kitchen_overview', 'furniture_kitchen_slots']);
  expect(r.spec.modules.reduce((q, m) => q + m.drawers, 0)).toBe(4);
  expect(JSON.stringify(r.spec)).not.toContain('UNSOURCED-ONLY-123');
});

it('у многоуровневого пенала спрашивает параметры фасадов в самих секциях', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  vi.stubGlobal('fetch', async (_url: unknown, opts: RequestInit) => {
    const p = JSON.parse(String(opts.body)),
      f = p.tools[0].function,
      n = f.name;
    if (n === 'furniture_kitchen_overview')
      return completed(n, {
        name: 'Кухонный ряд',
        plans: [
          {
            id: 'tall',
            name: 'Пенал',
            kind: 'tall',
            origin: [0, 0, 0],
            yaw: 0,
            length: 600,
            height: 2200,
            depth: 600,
            purpose: 'колонна',
          },
        ],
      });
    if (n === 'furniture_kitchen_run') return limited();
    if (n === 'furniture_kitchen_slots')
      return completed(n, {
        runId: 'tall',
        slots: [
          {
            id: 'tower',
            name: 'Колонна',
            width: 600,
            kind: 'doors',
            form: 'stacked',
            purpose: 'ниша и верхняя витрина',
          },
        ],
      });
    expect(f.parameters.properties).toHaveProperty('zones');
    expect(f.parameters.properties).not.toHaveProperty('drawers');
    expect(f.parameters.properties).not.toHaveProperty('front');
    return completed(n, {
      id: 'tower',
      name: 'Колонна',
      width: 600,
      kind: 'doors',
      zones: [
        { id: 'bottom', name: 'Нижняя зона', height: 1600, kind: 'doors', doors: 1 },
        {
          id: 'upper',
          name: 'Верхняя зона',
          height: 600,
          kind: 'doors',
          doors: 1,
          front: 'glass',
          glass: 'graphite',
        },
      ],
    });
  });
  const r = await planWebTurn({
    text: 'Построй кухонный гарнитур из колонны с витриной.',
    images: [],
    current: null,
    history: [],
  });
  if (r.kind !== 'propose') throw Error(r.text);
  expect(compileScene(r.spec).panels.some((p) => p.materialId === 'front-glass-graphite-6')).toBe(
    true,
  );
});

function completed(name: string, args: unknown) {
  return Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'checked',
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  });
}
const limited = () =>
  Response.json({
    choices: [{ finish_reason: 'length', message: { role: 'assistant', content: null } }],
    usage: { completion_tokens: 4_000 },
  });

it('при повторе кухни использует прежние проверенные ряды и запрашивает только недостроенный', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  const question = 'Спроектируй кухонный гарнитур с островом.',
    project = 'test-resume-confirmed-rows';
  let interruptions = 0;
  const names: string[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, opts: RequestInit) => {
    const body = JSON.parse(String(opts.body)),
      name = body.tools[0].function.name;
    names.push(name);
    if (name === 'furniture_kitchen_overview')
      return completed(name, {
        name: 'Кухня',
        plans: [
          {
            id: 'base',
            kind: 'lower',
            name: 'Стена',
            length: 600,
            depth: 600,
            height: 900,
            placement: { type: 'wall', wall: 'back' },
            purpose: 'шкаф',
          },
          {
            id: 'isle',
            kind: 'island',
            name: 'Остров',
            length: 600,
            depth: 600,
            height: 900,
            placement: { type: 'island', parallelTo: 'back', aisle: 900 },
            purpose: 'шкаф',
          },
        ],
      });
    const id = JSON.stringify(body.messages).includes('только ряд isle') ? 'isle' : 'base';
    if (id === 'isle' && interruptions < 2) {
      interruptions++;
      return new Response(null, { status: 504 });
    }
    return completed(name, {
      runId: id,
      modules: [{ id: id + '-cab', name: 'Тумба', kind: 'doors', width: 600 }],
    });
  });
  const data = { images: [], current: null, sessionId: project };
  await expect(planWebTurn({ ...data, history: [], text: question })).rejects.toMatchObject({
    code: 'PROVIDER_TIMEOUT',
  });
  expect(names).toEqual([
    'furniture_kitchen_overview',
    'furniture_kitchen_run',
    'furniture_kitchen_run',
    'furniture_kitchen_run',
  ]);
  names.length = 0;
  const ready = await planWebTurn({
    ...data,
    history: [{ role: 'user', text: question }],
    text: 'попробуй снова',
  });
  expect(ready.kind).toBe('propose');
  expect(names).toEqual(['furniture_kitchen_run']);
});
it('продолжает тот же шаг после временной недоступности и сохраняет выбранный бюджет модели', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY','test');
  const requests: Wire[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, opts: RequestInit) => {
    requests.push(JSON.parse(String(opts.body)));
    return requests.length === 1 ? new Response(null,{status:503}) : completed('test_step',{width:400});
  });
  const report = vi.fn();
  const ctx = createStepContext('opencode-go/glm-5.3-flash','retry-transient',Date.now()+60_000,report);
  const reply = await ctx.call({messages:[{role:'user',content:'Верни ширину.'}],
    tools:[furnitureTool('test_step','CAD',z.object({width:z.number()}))],session:ctx.session,deadline:ctx.deadline});
  expect(reply.tool_calls?.[0].function.name).toBe('test_step');
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual(requests[1]);
  expect(report).toHaveBeenCalledWith(expect.objectContaining({title:'Восстанавливаю соединение с моделью'}));
});

type Wire = {
  model: string;
  reasoning_effort: string;
  max_tokens: number;
  tools: { function: { name: string } }[];
  messages: unknown[];
};

it('распределяет общий заказ ящиков и проверяет ширину отдельного карго в готовой кухне',async()=>{
  vi.stubEnv('OPENCODE_GO_API_KEY','test');
  const names:string[]=[];
  vi.stubGlobal('fetch',async(_url:unknown,opts:RequestInit)=>{
    const p:Wire=JSON.parse(String(opts.body)),n=p.tools[0].function.name;names.push(n);
    if(n==='furniture_kitchen_overview')return completed(n,{name:'Комплект',plans:[
      {id:'lower',name:'Тумбы',kind:'lower',placement:{type:'wall',wall:'left'},length:900,height:900,depth:600,purpose:'ящики'},
      {id:'wall',name:'Пенал',kind:'tall',placement:{type:'wall',wall:'back'},length:350,height:2200,depth:600,purpose:'карго'},
      {id:'island',name:'Остров',kind:'island',placement:{type:'island',parallelTo:'back'},length:700,height:900,depth:600,purpose:'дверцы'},
    ]});
    if(n==='furniture_kitchen_inventory')return completed(n,{drawerRows:['lower','lower','lower','lower'],columnRow:'wall'});
    const msg=JSON.stringify(p.messages);
    if(msg.includes('только ряд lower'))return completed(n,{runId:'lower',modules:[{id:'box',name:'Четыре ящика',kind:'drawers',width:900,drawers:4}]});
    if(msg.includes('только ряд wall'))return completed(n,{runId:'wall',modules:[{id:'rack',name:'Карго',kind:'pullout',width:350}]});
    return completed(n,{runId:'island',modules:[{id:'cupboard',name:'Распашная секция',kind:'doors',width:700}]});
  });
  const result=await planWebTurn({text:'Спроектируй кухню. Всего 4 выдвижных ящика. Ширина выдвижной высокой колонны 350 мм.',current:null,images:[],history:[]});
  if(result.kind!=='propose')throw Error(result.text);
  expect(names).toContain('furniture_kitchen_inventory');
  expect(result.spec.modules.reduce((n,m)=>n+m.drawers,0)).toBe(4);
  expect(result.spec.modules.find(m=>m.name==='Карго')?.width).toBe(350);
});
const image = (n: number) => ({
  name: n + '.png',
  source: 'project' as const,
  mimeType: 'image/png' as const,
  data: Buffer.from([n]).toString('base64'),
});

it('создаёт первую редакцию произвольного изделия по узлам после незавершённого общего предложения', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  const steps: string[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, opts: RequestInit) => {
    const p: Wire = JSON.parse(String(opts.body)),
      name = p.tools.length === 1 ? p.tools[0].function.name : 'initial';
    steps.push(name);
    if (name === 'initial') return limited();
    if (name === 'furniture_plan_parts')
      return completed(name, {
        manifest: {
          name: 'Пристенная полка',
          nodes: [{ kind: 'panel', id: 'shelf', label: 'Полка' }],
          assumptions: [],
        },
      });
    return completed(name, {
      node: {
        id: 'shelf',
        name: 'Полка',
        plane: 'xz',
        uSize: 920,
        vSize: 310,
        thickness: 18,
        materialId: 'board-oak',
      },
    });
  });
  const result = await planWebTurn({
    text: 'Спроектируй пристенную полку 920 × 310 мм.',
    current: null,
    images: [],
    history: [],
  });
  expect(steps).toEqual(['initial', 'furniture_plan_parts', 'furniture_build_part']);
  expect(result.kind).toBe('propose');
  if (result.kind === 'propose')
    expect(compileScene(result.spec).panels[0].max).toEqual([920, 18, 310]);
});

it('показывает исчерпанную квоту провайдера отдельно от лимита длины и не запускает новую сборку', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  const request = vi.fn(async () => new Response(null, { status: 429 }));
  vi.stubGlobal('fetch', request);
  await expect(
    planWebTurn({ text: 'Собери стеллаж.', images: [], history: [], current: null }),
  ).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMIT' });
  expect(request).toHaveBeenCalledTimes(1);
});

it('повторяет только соответствующий этап при двух независимых length и сохраняет выбранную модель', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  vi.stubEnv('OPENCODE_GO_REASONING_EFFORT', 'low');
  vi.stubEnv('PERO_CAD_VISION_POLICY', 'adaptive');
  const requests: Wire[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, opts: RequestInit) => {
    const p: Wire = JSON.parse(String(opts.body));
    requests.push(p);
    return requests.length % 2 ? limited() : completed('test_step', { width: 400 });
  });
  const ctx = createStepContext('opencode-go/glm-5.3-flash', 'steps', Date.now() + 60000);
  const req = {
    messages: [{ role: 'system', content: 'CAD' }],
    tools: [furnitureTool('test_step', 'stage', z.object({ width: z.number() }))],
    session: ctx.session,
    deadline: ctx.deadline,
  };
  await ctx.call(req, 'reference');
  await ctx.call(req, 'review');
  expect(requests.map((r) => r.reasoning_effort)).toEqual(['max', 'max', 'max', 'max']);
  expect(requests.map((r) => r.max_tokens)).toEqual([131_072, 131_072, 131_072, 131_072]);
  expect(new Set(requests.map((r) => r.model))).toEqual(new Set(['glm-5.3-flash']));
  expect(JSON.stringify(requests[1].messages)).not.toContain('существующие id');
  expect(JSON.stringify(requests[3].messages)).toContain('вердикт');
});

it('на повторе первой кухни читает упорядоченные фото, собирает ряды и дробит только переполнившийся ряд', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  const names: string[] = [],
    refs: string[][] = [];
  const job =
    'Спроектируй кухню по трём изображениям. Второе определяет отделку, третье содержит размеры.';
  let r = 0;
  vi.stubGlobal('fetch', async (_url: unknown, opts: RequestInit) => {
    const p: Wire = JSON.parse(String(opts.body)),
      name = p.tools[0].function.name;
    names.push(name);
    if (name === 'furniture_read_source') {
      const text = JSON.stringify(p.messages);
      refs.push([1, 2, 3].map((i) => image(i).data).filter((id) => text.includes('base64,' + id)));
      expect(text).toContain(job);
      const i = refs.length;
      return completed(name, {
        role: ['layout', 'appearance', 'specification'][i - 1],
        subject: 'Кухонный гарнитур',
        layout: i === 1 ? ['два прямых ряда'] : [],
        requirements: [],
        measured: i === 3 ? [{ label: 'Ширина тумбы', mm: 600 }] : [],
        uncertainty: [],
      });
    }
    if (name === 'furniture_kitchen_overview')
      return completed(name, {
        name: 'Два ряда кухни',
        assumptions: ['Эскизное размещение.'],
        plans: [
          {
            id: 'wall',
            name: 'У стены',
            kind: 'lower',
            placement: { type: 'wall', wall: 'back' },
            length: 600,
            depth: 600,
            height: 900,
            purpose: 'нижняя тумба',
          },
          {
            id: 'island',
            name: 'Остров',
            kind: 'island',
            placement: { type: 'island', parallelTo: 'back', aisle: 800 },
            length: 600,
            depth: 600,
            height: 900,
            purpose: 'остров',
          },
        ],
      });
    if (name === 'furniture_kitchen_run') {
      if (++r === 1) return limited();
      return completed(name, {
        runId: 'island',
        modules: [{ id: 'box-island', name: 'Тумба острова', kind: 'doors', width: 600 }],
      });
    }
    if (name === 'furniture_kitchen_slots')
      return completed(name, {
        runId: 'wall',
        slots: [{ id: 'cabinet', name: 'Тумба', width: 600, purpose: 'тумба с фасадом' }],
      });
    if (name === 'furniture_kitchen_module')
      return completed(name, { id: 'cabinet', name: 'Тумба', width: 600, kind: 'doors' });
    if (name === 'furniture_check_kitchen') return completed(name, { views: [{ image: 2, comparison: 'compared' }], checks: [] });
    throw Error('Лишний вызов ' + name);
  });
  const result = await planWebTurn({
    text: 'попробуй снова',
    history: [
      { role: 'user', text: job },
      { role: 'user', text: 'попробуй снова' },
    ],
    images: [image(1), image(2), image(3)],
    current: null,
    sessionId: 'test-retry-kitchen',
  });
  expect(result.kind).toBe('propose');
  if (result.kind !== 'propose') throw Error(result.text);
  expect(compileScene(result.spec).panels.length).toBeGreaterThan(8);
  expect(refs).toEqual([[image(1).data], [image(2).data], [image(3).data]]);
  expect(names).toEqual([
    'furniture_read_source',
    'furniture_read_source',
    'furniture_read_source',
    'furniture_kitchen_overview',
    'furniture_kitchen_run',
    'furniture_kitchen_slots',
    'furniture_kitchen_module',
    'furniture_kitchen_run',
    'furniture_check_kitchen',
  ]);
});

it('сохраняет проверенную геометрию, когда необязательные увеличения и визуальная сверка достигли лимита', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  let reference = 0,
    review = 0;
  const brief = {
    subject: 'Закрытый шкаф',
    mounting: 'floor',
    doors: 1,
    drawers: 0,
    drawerArrangement: 'unclear',
    frontMachining: 'grooves',
    ringsPerFront: null,
    handles: 'none',
    carcass: 'unclear',
    front: 'unclear',
    hardware: [],
    observations: [],
    allowScaleEstimate: true,
    wantsDesign: true,
  };
  vi.stubGlobal('fetch', async (_url: unknown, opts: RequestInit) => {
    const p: Wire = JSON.parse(String(opts.body)),
      name = p.tools[0].function.name;
    if (name === 'furniture_read_reference')
      return ++reference === 1 ? completed(name, brief) : limited();
    if (name === 'furniture_compare_geometry') {
      review++;
      return limited();
    }
    return completed('furniture_build_casework', {
      id: 'case',
      name: 'Шкаф',
      width: 600,
      height: 720,
      depth: 400,
      bottomAboveFloor: 0,
      drawerCount: 0,
      drawerLayout: 'stacked',
      doors: 1,
      bodyMaterialId: 'board-oak',
      frontMaterialId: 'front-oak',
      frontRelief: { rings: 1, firstInset: 25, spacing: 20, width: 8, depth: 3, style: 'v-groove' },
    });
  });
  const result = await planWebTurn({
    text: 'Построй напольный шкаф по фото.',
    history: [],
    images: [image(1)],
    current: null,
  });
  expect(result.kind).toBe('propose');
  expect(reference).toBe(3);
  expect(review).toBe(2);
  expect(result.text).toContain('Визуальная сверка');
  if (result.kind === 'propose')
    expect(compileScene(result.spec).panels.some((p) => p.milling?.length)).toBe(true);
});
