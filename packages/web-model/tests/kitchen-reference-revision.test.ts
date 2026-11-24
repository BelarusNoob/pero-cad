import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { flatPoint } from '../src/contours.js';
import { framePoint } from '../src/frames.js';
import { buildKitchenLayout } from '../src/kitchen-layout.js';
import { planWebTurn } from '../src/planner.js';
import { applyKitchenRevision } from '../src/kitchen-reference-revision.js';
import { kitchenRevisionRows } from '../src/kitchen-revision-inventory.js';
import { restyleKitchenFronts } from '../src/kitchen-revision-fronts.js';
import { compileScene } from '../src/scene.js';
import { makeReviewImage } from '../src/reference-preview.js';
import { webSpecSchema, type ScenePanel, type Vec2 } from '../src/spec.js';

const cadImage = Buffer.from('synthetic CAD control scene');
vi.mock('../src/reference-preview.js', () => ({ makeReviewImage: vi.fn(async () => cadImage) }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.mocked(makeReviewImage).mockClear();
});

const handle = { length: 128, centers: 96, projection: 26, barDiameter: 10, postDiameter: 10 };
const islandIds = ['island-store', 'island-hob'];
const windowTop = 'window-worktop/run';

function kitchen() {
  const { spec } = buildKitchenLayout(
    {
      name: 'Угловая кухня',
      plans: [
        {
          id: 'window',
          name: 'Подоконный ряд',
          kind: 'lower',
          length: 2100,
          height: 900,
          depth: 640,
          origin: [640, 0, 0],
          yaw: 270,
          purpose: 'Мойка, ящики и хранение',
        },
        {
          id: 'high',
          name: 'Пенал',
          kind: 'tall',
          length: 600,
          height: 2200,
          depth: 580,
          origin: [450, 0, 2400],
          yaw: 0,
          purpose: 'Хранение',
        },
        {
          id: 'island',
          name: 'Остров',
          kind: 'island',
          length: 1300,
          height: 900,
          depth: 850,
          origin: [2300, 0, 400],
          yaw: 270,
          purpose: 'Варочная и рабочая поверхность',
        },
      ],
    },
    [
      {
        runId: 'window',
        worktop: { windowSill: { start: 220, width: 850, extraDepth: 180 } },
        modules: [
          {
            id: 'sink',
            name: 'Мойка',
            kind: 'sink',
            width: 800,
            equipment: {
              kind: 'sink',
              width: 540,
              depth: 406,
              height: 185,
              cutout: { x: 135, z: 122, width: 510, depth: 380, radius: 12 },
            },
          },
          { id: 'drawers', name: 'Ящики', kind: 'drawers', width: 700, drawers: 4 },
          { id: 'storage', name: 'Нижний шкаф', kind: 'doors', width: 600, shelves: 1 },
        ],
      },
      {
        runId: 'high',
        modules: [{ id: 'closet', name: 'Глухой пенал', kind: 'doors', width: 600, handle, front: 'frame' }],
      },
      {
        runId: 'island',
        modules: [
          { id: 'store', name: 'Корпус острова', kind: 'doors', width: 650, doors: 2, handle },
          {
            id: 'hob',
            name: 'Корпус варочной',
            kind: 'doors',
            width: 650,
            handle,
            equipment: {
              kind: 'cooktop',
              width: 530,
              depth: 402,
              cutout: { x: 75, z: 210, width: 500, depth: 374, radius: 10 },
            },
          },
        ],
      },
    ],
  );
  return webSpecSchema.parse({
    ...spec,
    objectEdits: [
      ...(spec.objectEdits ?? []),
      ...[...islandIds, 'island-worktop'].map((id) => ({
        action: 'translate',
        target: { kind: 'module', id },
        delta: [-120, 0, 80],
      })),
    ],
  });
}

const done = (tool: string, args: object) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [
            { id: 'test-result', type: 'function', function: { name: tool, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
  });
type RequestBody = { messages: unknown[]; tools: { function: { name: string } }[]; tool_choice: unknown };
const photo = (name: string, bytes: string, source: 'current' | 'project', sourceTurnOffset: number) => ({
  mimeType: 'image/png' as const,
  name,
  data: Buffer.from(bytes).toString('base64'),
  source,
  sourceTurnId: `turn-${sourceTurnOffset}`,
  sourceTurnOffset,
});

function cutCoordinates(panel: ScenePanel) {
  const world = ([u, v]: Vec2) =>
    (panel.frame ? framePoint(panel.frame, [u, v, 0]) : flatPoint(panel.plane, panel.min, u, v, 0)).map(
      (value) => Math.round(value * 1e6) / 1e6,
    );
  return panel
    .contours!.slice(1)
    .flatMap((loop) =>
      loop.flatMap((s) =>
        s.type === 'circle'
          ? [world(s.center)]
          : s.type === 'arc'
            ? [world(s.start), world(s.end), world(s.center)]
            : [world(s.start), world(s.end)],
      ),
    );
}

const wording =
  'Исправь фасады кухни по свежему референсу. Убери дверцы на острове и поставь глухую панель. Отдели подоконник от столешницы.';

describe('Правка существующей кухни через planWebTurn', () => {
  it('исправляет проверенный по рендеру поворот фактуры как самостоятельную правку и оставляет геометрию исходной', async () => {
    const original=kitchen();
    const island=applyKitchenRevision({current:original,text:'На остров глухую панель из светлого травертина.',history:[],images:[]},
      kitchenRevisionRows(original),{island:{row:'island',side:'front',finish:'light-travertine',ends:'both'}});
    if(island.kind!=='propose')throw Error(island.text);
    const raw=compileScene(island.spec);
    const front=raw.panels.find(p=>p.role==='fixed-fascia')!;
    const current=webSpecSchema.parse({...island.spec,objectEdits:[...(island.spec.objectEdits??[]),{action:'setAppearance',
      target:{kind:'part',id:front.id},texture:{image:'light-travertine-grain',rotationDeg:90,scaleMm:1200}}]});
    const fetch=vi.fn(()=>{throw Error('Для известной ориентации достаточно CAD');});
    vi.stubGlobal('fetch',fetch);
    const text='Исправь только направление прожилок светлого травертина. На всех вертикальных деталях рисунок направь вверх. На столешницах и отдельном подоконнике — вдоль длинной стороны.';
    const result=await planWebTurn({current,text,images:[],history:[]});
    if(result.kind!=='propose')throw Error(result.text);
    const scene=compileScene(result.spec),fixed=scene.panels.find(p=>p.id===front.id)!;
    expect(fixed.min).toEqual(front.min);expect(fixed.max).toEqual(front.max);
    expect(scene.materials.find(m=>m.id===fixed.materialId)?.texture).toMatchObject({rotationDeg:0,scaleMm:1200});
    expect((await planWebTurn({current:result.spec,text,images:[],history:[]})).kind).toBe('answer');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('сохраняет известную фрезеровку и ручки в закрытой на фото секции и возвращает реальные детали из выбранной редакции', () => {
    const original = kitchen(),
      ids = ['high-closet'];
    const request = {
      current: original,
      text: 'Исправь вид кухни по фото',
      history: [],
      images: [photo('view.jpg', 'view', 'current', 0)],
    };
    const hidden = applyKitchenRevision(request, kitchenRevisionRows(original), {
      styles: [{ row: 'high', finish: 'pale-oak', face: 'slab', handles: 'none', visibility: 'obscured' }],
    });
    if (hidden.kind !== 'propose') throw Error(hidden.text);
    const geometry = (spec: typeof original) => {
      const scene = compileScene(spec);
      return {
        milling: scene.panels.find((p) => p.id === 'high-closet/door-0')?.milling ?? [],
        handles: scene.solids
          ?.filter((p) => p.moduleId === ids[0] && p.id.includes('-handle/'))
          .map((p) => [p.id, p.min, p.max]),
      };
    };
    expect(geometry(original).milling.length).toBeGreaterThan(0);
    expect(geometry(original).handles?.length).toBeGreaterThan(0);
    expect(geometry(hidden.spec)).toEqual(geometry(original));
    const cleared = restyleKitchenFronts(hidden.spec, { moduleIds: ids, front: 'slab', handle: 'none' });
    expect(geometry(cleared).milling).toEqual([]);
    const restored = applyKitchenRevision(
      {
        ...request,
        current: cleared,
        referenceSpec: original,
        text: 'Верни обработку и ручки из редакции 02.',
      },
      kitchenRevisionRows(cleared),
      { restoreFronts: ['high'] },
    );
    if (restored.kind !== 'propose') throw Error(restored.text);
    expect(geometry(restored.spec)).toEqual(geometry(original));
    expect(restored.spec.modules.find((m) => m.id === ids[0])?.frontMaterial).toBe('front-oak-pale-19');
  });
  it('передаёт только свежий референс и исправляет ошибочный выбор стороны и подоконника', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    const spec = kitchen(),
      snapshot = JSON.stringify(spec),
      before = compileScene(spec);
    const latest = photo('new.png', 'new target - fixed panel', 'current', 0);
    const stale = photo('old.png', 'old target - doors and connected sill', 'project', 1);
    const sent: RequestBody[] = [];
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const body: RequestBody = JSON.parse(String(init.body));
      sent.push(body);
      if (body.tools[0].function.name === 'furniture_compare_geometry')
        return done('furniture_compare_geometry', { views: [{ image: 1, comparison: 'compared', differences: [] }] });
      return done('furniture_revise_kitchen', {
        island: { row: 'island', side: 'back', finish: 'light-stone' },
        sill: { worktop: windowTop, mode: 'remove' },
        styles: [
          { row: 'high', finish: 'pale-oak', face: 'slab', handles: 'none', visibility: 'clearly-visible' },
        ],
      });
    });
    const answer = await planWebTurn({
      current: spec,
      text: wording,
      images: [stale, latest],
      history: [
        {
          role: 'user',
          text: 'ПРЕЖНЕЕ ЗАДАНИЕ: оставь на острове двери, а подоконник сделай продолжением столешницы.',
        },
        { role: 'assistant', text: 'Кухня построена.' },
      ],
    });
    expect(sent).toHaveLength(2);
    expect(sent[0].tools.map((tool) => tool.function.name)).toEqual(['furniture_revise_kitchen']);
    expect(sent[1].tools.map((tool) => tool.function.name)).toEqual(['furniture_compare_geometry']);
    expect(JSON.stringify(sent[1].messages)).toContain(latest.data);
    expect(JSON.stringify(sent[1].messages)).not.toContain(stale.data);
    expect(sent[0].tool_choice).toEqual({ type: 'function', function: { name: 'furniture_revise_kitchen' } });
    const prompt = JSON.stringify(sent[0].messages);
    expect(prompt).toContain(latest.data);
    expect(prompt).not.toContain(stale.data);
    expect(prompt).not.toContain('ПРЕЖНЕЕ ЗАДАНИЕ');
    expect(prompt).toContain(cadImage.toString('base64'));
    expect(prompt).toContain('состояние ДО правки');
    expect(prompt).toContain(windowTop);
    if (answer.kind !== 'propose') throw new Error(answer.text);
    const updated = compileScene(answer.spec);
    const cover = updated.panels.filter((part) => part.role === 'fixed-fascia');
    expect(cover).toHaveLength(1);
    expect(cover[0].frame).toMatchObject({ width: 1300, height: 880, thickness: 20 });
    expect(updated.panels.filter((p) => islandIds.includes(p.moduleId) && p.role === 'front')).toHaveLength(0);
    expect(updated.solids?.some((p) => islandIds.includes(p.moduleId) && p.id.includes('-handle/'))).toBe(
      false,
    );
    expect(updated.motions?.some((m) => m.tracks.some((t) => t.partIds.includes(cover[0].id)))).toBe(false);
    expect(updated.panels.find((p) => p.id === 'island-worktop/run')).toEqual(
      before.panels.find((p) => p.id === 'island-worktop/run'),
    );
    const hob = (parts: typeof updated.solids) =>
      parts?.filter((p) => p.moduleId === 'island-hob' && p.role === 'appliance-envelope');
    expect(hob(updated.solids)?.length ?? 0).toBeGreaterThan(0);
    expect(hob(updated.solids)).toEqual(hob(before.solids));
    const sill = updated.panels.find((p) => p.name === 'Подоконник')!;
    const top = updated.panels.find((p) => p.id === windowTop)!;
    expect(sill.frame).toMatchObject({ width: 850, height: 180 });
    expect(sill.min[1]).toBeGreaterThan(top.max[1]);
    expect(top.contours?.[0]).toHaveLength(4);
    expect(cutCoordinates(top)).toEqual(cutCoordinates(before.panels.find((p) => p.id === windowTop)!));
    expect(updated.panels.filter((p) => p.role === 'drawer-front')).toEqual(
      before.panels.filter((p) => p.role === 'drawer-front'),
    );
    expect(updated.panels.filter((p) => p.role === 'drawer-front')).toHaveLength(4);
    expect(updated.solids?.filter((p) => p.moduleId === 'window-sink')).toEqual(
      before.solids?.filter((p) => p.moduleId === 'window-sink'),
    );
    expect(updated.panels.filter((p) => p.moduleId === 'window-storage')).toEqual(
      before.panels.filter((p) => p.moduleId === 'window-storage'),
    );
    expect(updated.panels.find((p) => p.id === 'high-closet/door-0')).toMatchObject({
      materialId: 'front-oak-pale-19',
      holes: [],
    });
    expect(updated.panels.find((p) => p.id === 'high-closet/door-0')?.milling ?? []).toHaveLength(0);
    expect(answer.spec.objectEdits?.slice(0, spec.objectEdits!.length)).toEqual(spec.objectEdits);
    expect(JSON.stringify(spec)).toBe(snapshot);
  });

  it('применяет однозначные команды без фотографий, даже если модель просит другой редактор', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    const request = vi.fn(async () => done('furniture_revise_kitchen', { useGeneralEditor: true }));
    vi.stubGlobal('fetch', request);
    const answer = await planWebTurn({ current: kitchen(), history: [], images: [], text: wording });
    if (answer.kind !== 'propose') throw new Error(answer.text);
    expect(request).toHaveBeenCalledTimes(1);
    const scene = compileScene(answer.spec);
    expect(scene.panels.filter((p) => p.role === 'fixed-fascia')).toHaveLength(1);
    expect(scene.panels.filter((p) => p.name === 'Подоконник')).toHaveLength(1);
  });

  it.each(['provider-413', 'large-batch'])(
    'сохраняет все источники кухонной правки при %s и строит контрольный кадр один раз',
    async (limit) => {
      vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
      const oversized = limit === 'large-batch';
      const opened: number[] = [];
      const urls: string[] = [];
      const photos = Array.from({ length: oversized ? 20 : 2 }, (_, i) => {
        const bytes = Buffer.from('Source view ' + (i + 1));
        const fixture = photo('source-' + (i + 1) + '.png', bytes.toString(), 'current', 0);
        urls.push('data:image/png;base64,' + fixture.data);
        return {
          ...fixture,
          byteLength: oversized ? 8 * 1024 * 1024 : bytes.length,
          contentHash: createHash('sha256').update(bytes).digest('hex'),
          get data() {
            opened.push(i + 1);
            return fixture.data;
          },
        };
      });
      const comparison = 'data:image/png;base64,' + cadImage.toString('base64');
      const reads: number[] = [];
      const revisions: string[][] = [];
      const reviewed: number[] = [];
      vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
        const body: RequestBody = JSON.parse(String(init.body));
        const name = body.tools[0].function.name;
        const message = body.messages[1] as { content: { image_url?: { url: string } }[] };
        const attachments = message.content.flatMap(part => part.image_url ? [part.image_url.url] : []);
        if (name === 'furniture_read_source') {
          expect(attachments).toHaveLength(1);
          const index = urls.indexOf(attachments[0]) + 1;
          reads.push(index);
          return done(name, {
            role: 'appearance', subject: 'Кухонный фасад', layout: [],
            requirements: ['Видимая отделка на источнике ' + index], measured: [], uncertainty: [],
          });
        }
        if (name === 'furniture_compare_geometry') {
          const ids = [...new Set([...JSON.stringify(message.content).matchAll(/Целевое изображение №(\d+)/gu)]
            .map(match => Number(match[1])))];
          reviewed.push(...ids);
          expect(attachments).toEqual([...ids.map(id => urls[id - 1]), comparison]);
          return done(name, { views: ids.map(image => ({ image, comparison: 'compared', differences: [] })) });
        }
        expect(name).toBe('furniture_revise_kitchen');
        revisions.push(attachments);
        if (!oversized && revisions.length === 1) return new Response('Payload too large', { status: 413 });
        expect(JSON.stringify(message)).toContain('Видимая отделка на источнике ' + photos.length);
        return done(name, {
          island: { row: 'island', side: 'front', finish: 'light-stone' },
          sill: { worktop: windowTop, mode: 'separate' },
        });
      });
      const answer = await planWebTurn({ current: kitchen(), text: wording, history: [], images: photos });
      if (answer.kind !== 'propose') throw Error(answer.text);
      const expectedIndices = photos.map((_, i) => i + 1);
      expect(reads).toEqual(expectedIndices);
      expect(opened).toEqual(oversized ? [...expectedIndices, ...expectedIndices] : [...expectedIndices, ...expectedIndices, ...expectedIndices]);
      expect(revisions).toEqual(oversized ? [[comparison]] : [[...urls, comparison], [comparison]]);
      expect(reviewed).toEqual(expectedIndices);
      expect(makeReviewImage).toHaveBeenCalledTimes(2);
      expect(compileScene(answer.spec).panels.filter(part => part.role === 'fixed-fascia')).toHaveLength(1);
    },
  );

  it('принимает законченный план с подсказкой о направлении прожилок и выполняет независимую правку по реальному id', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    const steps: string[] = [];
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as RequestBody;
      if (body.tools[0].function.name === 'furniture_revise_kitchen') {
        steps.push('rows');
        return done('furniture_revise_kitchen', {
          island: { row: 'island', side: 'front', finish: 'light-travertine', stoneVeinDirection: 'vertical' },
          additionalChange: 'Добавь вторую полку в корпус window-storage.',
        });
      }
      steps.push('part');
      return done('furniture_edit_objects', {
        operations: [
          { action: 'setParameters', target: { kind: 'module', id: 'window-storage' }, params: { shelves: 2 } },
        ],
      });
    });
    const result = await planWebTurn({
      current: kitchen(),
      history: [],
      images: [],
      text: 'Поставь на остров глухую панель из светлого травертина. Прожилки вертикально. Добавь вторую полку в корпус window-storage.',
    });
    if (result.kind !== 'propose') throw Error(result.text);
    const scene = compileScene(result.spec);
    expect(steps).toEqual(['rows', 'part']);
    expect(scene.panels.find((p) => p.role === 'fixed-fascia')?.materialId).toBe(
      'worktop-quartz-travertine-light-20',
    );
    expect(scene.panels.filter((p) => p.moduleId === 'window-storage' && p.role === 'shelf')).toHaveLength(2);
  });

  it('для обычной правки с проектным фото сохраняет общий редактор объектов', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    const spec = kitchen();
    const calls: string[][] = [];
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const body: RequestBody = JSON.parse(String(init.body));
      calls.push(body.tools.map((tool) => tool.function.name));
      return done('furniture_edit_objects', {
        operations: [
          { action: 'setParameters', target: { kind: 'module', id: 'window-storage' }, params: { shelves: 2 } },
        ],
      });
    });
    const result = await planWebTurn({
      current: spec,
      text: 'Добавь вторую полку в корпус window-storage.',
      history: [],
      images: [photo('earlier.png', 'inherited reference', 'project', 1)],
    });
    if (result.kind !== 'propose') throw new Error(result.text);
    expect(calls.flat()).toContain('furniture_edit_objects');
    expect(calls.flat()).not.toContain('furniture_revise_kitchen');
    const scene = compileScene(result.spec);
    expect(scene.panels.filter((p) => p.moduleId === 'window-storage' && p.role === 'shelf')).toHaveLength(2);
    expect(scene.panels.filter((p) => p.role === 'fixed-fascia')).toHaveLength(0);
    expect(result.spec.modules.filter((m) => islandIds.includes(m.id))).toEqual(
      spec.modules.filter((m) => islandIds.includes(m.id)),
    );
  });
});
