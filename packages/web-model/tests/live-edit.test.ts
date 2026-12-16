import { afterEach, expect, it, vi } from 'vitest';
import { callModel } from '../src/go.js';
import { planWebTurn } from '../src/planner.js';
import { describeEdits, editExisting, editObjectsToolSchema, editOperationInfo, inspectFeatures } from '../src/edit-plan.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema } from '../src/spec.js';
import type { WebActivity } from '../src/activity.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('подсказывает допустимый артикул кромки и однозначный адрес детали в небольшой модели',()=>{
  const spec=webSpecSchema.parse({version:1,name:'Полка',panels:[{id:'shelf',name:'Полка',materialId:'board-oak',plane:'xz',uSize:400,vSize:300,thickness:18}]});
  const op={action:'setEdge',target:{kind:'part',id:'shelf/panel'},params:{selector:{kind:'side',side:'bottom'},edge:{materialId:'edge-oak',thickness:2}}};
  const tool=editObjectsToolSchema(compileScene(spec));
  expect(tool.safeParse({operations:[op]}).success).toBe(true);
  expect(tool.safeParse({operations:[{...op,params:{...op.params,edge:{materialId:'oak',thickness:2}}}]}).success).toBe(false);
  const resolved=editExisting(spec,{operations:[{...op,target:{kind:'part',id:'shelf'}}]});
  expect(resolved.spec.objectEdits?.[0].target).toEqual(op.target);
  expect(resolved.scene.panels[0].edges[0]).toMatchObject({materialId:'edge-oak-2',thickness:2});
});

const round = webSpecSchema.parse({
  version: 1,
  name: 'Круглая тумба',
  assemblies: [
    { id: 'round-tumba-01', name: 'Круглая тумба', template: 'round-drawer-430', configuration: 'open' },
  ],
});
const toolName = 'furniture_edit_objects';
const axisEdit = {
  operations: [
    {
      action: 'setParameters',
      target: { kind: 'assembly', id: 'round-tumba-01' },
      params: { handlePlacement: 'centered' },
    },
  ],
};
const handleRequest =
  'ручка для открытия ящика находится не ровно по середине, не по оси ящика, поставь ее ровно';

it('завершает выбор после повторного чтения той же геометрии без ошибки и серии одинаковых запросов',async()=>{
  const questions = [{question:'Какую опору переставить?',options:[
    {label:'Левую',description:'Справа положение не изменится.'},
    {label:'Правую',description:'Слева положение не изменится.'}]}];
  vi.stubEnv('OPENCODE_GO_API_KEY','test');
  const calls:string[][]=[];
  vi.stubGlobal('fetch',async (_url:unknown,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    const names=body.tools.map((t:{function:{name:string}})=>t.function.name);
    calls.push(names);
    expect(calls.length).toBeLessThanOrEqual(4);
    const lookup=names.includes('furniture_features');
    return Response.json({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[
      {id:'step-'+calls.length,type:'function',function:{name:lookup?'furniture_features':'furniture_clarify',
        arguments:JSON.stringify(lookup?{}:{text:'Какую опору переставить — левую или правую?',questions})}},
    ]}}]});
  });
  const r=await planWebTurn({current:round,history:[],images:[],text:'Переставь опору ближе к фасаду.'});
  expect(r).toMatchObject({kind:'clarify',questions});
  expect(calls.length).toBe(4);
  expect(calls.at(-1)).toContain('furniture_edit_objects');
  expect(calls.at(-1)).not.toContain('furniture_inspect');
});

it('отдаёт публичную заметку до окончания SSE, собирает кадры UTF-8 и удаляет заметку из ответа', async () => {
  let wire!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      wire = controller;
    },
  });
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  vi.stubGlobal(
    'fetch',
    async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
  );
  const events: WebActivity[] = [];
  const result = callModel({
    messages: [{ role: 'system', content: 'CAD' }],
    tools: [
      { type: 'function', function: { name: toolName, parameters: { type: 'object', properties: {} } } },
    ],
    session: 'test',
    deadline: Date.now() + 15000,
    live: { stage: 'planning', key: 'model', report: (event) => events.push(event) },
  });
  const chunk = (delta: object, finish_reason: string | null = null) => {
    const bytes = new TextEncoder().encode(
      'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\r\n\r\n',
    );
    for (let i = 0; i < bytes.length; i += 7) wire.enqueue(bytes.subarray(i, i + 7));
  };
  chunk({ reasoning_content: 'private-provider-text-912' });
  chunk({
    tool_calls: [
      {
        index: 0,
        id: 'call',
        function: { name: toolName, arguments: '{"public_note":"Сверяю ручку с осью ящика."' },
      },
    ],
  });
  await vi.waitFor(() => expect(events.some((x) => x.detail === 'Сверяю ручку с осью ящика.')).toBe(true));
  chunk({ tool_calls: [{ index: 0, function: { arguments: ',"operations":[]}' } }] }, 'tool_calls');
  wire.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
  wire.close();
  const message = await result;
  expect(message.tool_calls?.[0].function).toEqual({ name: toolName, arguments: '{"operations":[]}' });
  expect(events.some((e) => e.title.includes('обдумывает'))).toBe(true);
  expect(JSON.stringify([events, message])).not.toContain('private-provider-text-912');
});

it('после finish_reason length повторяет компактную правку той же моделью и сохраняет открытую позу', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
  vi.stubEnv('OPENCODE_GO_REASONING_EFFORT', undefined);
  const calls: {
    model: string;
    reasoning_effort: string;
    max_tokens: number;
    tools: { function: { name: string } }[];
  }[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return Response.json({
      ...(calls.length === 1 ? { usage: { completion_tokens: 4_000 } } : {}),
      choices: [
        calls.length === 1
          ? { finish_reason: 'length', message: { role: 'assistant', content: null } }
          : {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                reasoning_content: 'private-provider-text-913',
                tool_calls: [
                  {
                    id: 'reply',
                    type: 'function',
                    function: {
                      name: toolName,
                      arguments: JSON.stringify({ public_note: 'Совмещаю места крепления.', ...axisEdit }),
                    },
                  },
                ],
              },
            },
      ],
    });
  });
  const activity: WebActivity[] = [];
  const result = await planWebTurn({
    current: round,
    text: handleRequest,
    history: [],
    images: [],
    onActivity: (event) => activity.push(event),
  });
  expect(calls).toHaveLength(2);
  expect(calls.map((c) => [c.model, c.reasoning_effort])).toEqual([
    ['glm-5.3-flash', 'max'],
    ['glm-5.3-flash', 'max'],
  ]);
  expect(calls.map(call => call.max_tokens)).toEqual([131_072, 131_072]);
  expect(calls[0].tools.map((t) => t.function.name)).not.toContain('furniture_apply');
  expect(result.kind === 'propose' && result.spec.assemblies?.[0]).toMatchObject({
    id: 'round-tumba-01',
    configuration: 'open',
    handlePlacement: 'centered',
  });
  expect(JSON.stringify(result)).not.toContain('Совмещаю места крепления');
  expect(JSON.stringify([activity, result])).not.toContain('private-provider-text-913');
  expect(activity.some((x) => x.title.includes('ограничения'))).toBe(true);
});

it('создание детали, правка параметров группы и обработка входят в одну проверяемую транзакцию', () => {
  const spec = webSpecSchema.parse({
    version: 1,
    name: 'Произвольное изделие',
    panels: [
      {
        id: 'old',
        name: 'Прежняя полка',
        materialId: 'board-oak',
        uSize: 310,
        vSize: 190,
        thickness: 18,
        plane: 'xz',
      },
    ],
  });
  const original = JSON.stringify(spec);
  const newPanel = { kind: 'panel', id: 'shelf' };
  const sourceChanges = [
    {
      action: 'addSource',
      target: newPanel,
      params: {
        name: 'Новая полка',
        materialId: 'board-oak',
        uSize: 370,
        vSize: 210,
        thickness: 18,
        plane: 'xz',
      },
    },
    { action: 'removeSource', target: { kind: 'panel', id: 'old' }, params: {} },
  ];
  const corner = {
    action: 'treatCorners',
    target: { kind: 'part', id: 'shelf/panel' },
    params: { corners: ['bottom-left'], treatment: 'round', size: 14 },
  };
  const result = editExisting(spec, { operations: [...sourceChanges, corner] });
  expect(result.scene.panels).toHaveLength(1);
  expect(result.scene.panels[0].contours?.[0].some((s) => s.type === 'arc')).toBe(true);
  expect(() =>
    editExisting(spec, {
      operations: [...sourceChanges, { ...corner, target: { kind: 'part', id: 'missing' } }],
    }),
  ).toThrow();
  expect(JSON.stringify(spec)).toBe(original);
  expect(editOperationInfo({ action: 'addSource', sourceKind: 'panel' })).toHaveProperty('requiredOnCreate');
});

it('изменяет радиус прежнего скругления и удаляет его вместе с исходной полкой', () => {
  const source = {
    name: 'Полка',
    materialId: 'board-oak',
    uSize: 400,
    vSize: 320,
    thickness: 18,
    plane: 'xz',
  };
  const target = { kind: 'part', id: 'shelf/panel' };
  const base = webSpecSchema.parse({
    version: 1,
    name: 'Две полки',
    panels: [
      { ...source, id: 'shelf' },
      { ...source, id: 'top', y: 220 },
    ],
    objectEdits: [
      {
        action: 'treatCorners',
        target,
        corners: ['bottom-left', 'bottom-right'],
        treatment: 'round',
        size: 12,
      },
    ],
  });
  const info = inspectFeatures(base, { targetId: target.id });
  expect(info.items[0]).toMatchObject({ index: 0, recordedAction: 'treatCorners', parameters: { size: 12 } });
  const changed = editExisting(base, {
    operations: [
      {
        action: 'changeFeature',
        target,
        params: { index: 0, recordedAction: 'treatCorners', parameters: { size: 25 } },
      },
    ],
  });
  expect(changed.spec.objectEdits).toHaveLength(1);
  const receipt=describeEdits({operations:[{action:'changeFeature',target:{kind:'part',id:'shelf/panel'},
    params:{index:0,recordedAction:'treatCorners',parameters:{size:25}}}]},changed.scene,changed.spec,base);
  expect(receipt).toContain('R25');
  const arc = changed.scene.panels[0].contours![0].find((seg) => seg.type === 'arc')!;
  expect(Math.hypot(arc.start[0] - arc.center[0], arc.start[1] - arc.center[1])).toBeCloseTo(25);
  const pristine = editExisting(changed.spec, {
    operations: [{ action: 'removeFeature', target, params: { index: 0, recordedAction: 'treatCorners' } }],
  });
  expect(pristine.spec.objectEdits).toEqual([]);
  expect(() =>
    editExisting(changed.spec, {
      operations: [
        {
          action: 'removeFeature',
          target: { kind: 'part', id: 'top/panel' },
          params: { index: 0, recordedAction: 'treatCorners' },
        },
      ],
    }),
  ).toThrow();
  const removed = editExisting(changed.spec, {
    operations: [{ action: 'removeSource', target: { kind: 'panel', id: 'shelf' }, params: {} }],
  });
  expect(removed.scene.panels.map((p) => p.id)).toEqual(['top/panel']);
  expect(removed.spec.objectEdits).toEqual([]);
  expect(base.objectEdits![0]).toHaveProperty('size', 12);
});
