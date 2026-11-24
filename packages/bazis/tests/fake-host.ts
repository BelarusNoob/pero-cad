/* Fake host БАЗИС: эмуляция нативного API для тестов интерпретатора v5.
 * Повторяет только ту поверхность globals, которой пользуется teril-agent.js:
 * Action, AddVertPanel/AddHorizPanel/AddFrontPanel, BeginBlock/EndBlock,
 * AddAssembly, ActiveMaterial, Model, NewVector, system, require('fs').
 *
 * Геометрия фейковая, но непротиворечивая: панели хранят min/max в «мировых»
 * координатах согласно вызову, кромки — на панели.
 */

export interface FakePanel {
  kind: 'panel';
  name: string;
  plane: 'vert' | 'horiz' | 'front';
  a1: number; b1: number; a2: number; b2: number; pos: number;
  thickness: number;
  material: string;
  butts: { elem: number; material: string; t: number; w: number; clip: boolean }[];
  userProps: Record<string, unknown>;
  parent: number | null; // индекс в объектах
  contour: { x: number; y: number }[]; // локальный контур для pickEdge
}

export interface FakeBlock {
  kind: 'block';
  name: string;
  userProps: Record<string, unknown>;
  parent: number | null;
  children: number[];
}

export interface FakeAssembly {
  kind: 'assembly';
  name: string;
  at: [number, number, number] | null;
  userProps: Record<string, unknown>;
  parent: number | null;
}

export interface FakeExtrude {
  kind: 'extrude';
  name: string;
  d: number;
  len: number;
  material: string;
  orientZ: [number, number, number];
  orientY: [number, number, number];
  at: [number, number, number];
  userProps: Record<string, unknown>;
  parent: number | null;
}

export type FakeObject = FakePanel | FakeBlock | FakeAssembly | FakeExtrude;

/** Мировые min/max фейковой панели — в канонических координатах ядра:
 *  vert: тонкая X, a по Y, b по Z; horiz: тонкая Y, a по X, b по Z;
 *  front: тонкая Z, a по X, b по Y. (Identity-профиль.) */
export function fakePanelBounds(p: FakePanel): { min: [number, number, number]; max: [number, number, number] } {
  const t = p.thickness;
  if (p.plane === 'vert') {
    return { min: [p.pos, p.a1, p.b1], max: [p.pos + t, p.a2, p.b2] };
  }
  if (p.plane === 'horiz') {
    return { min: [p.a1, p.pos, p.b1], max: [p.a2, p.pos + t, p.b2] };
  }
  return { min: [p.a1, p.b1, p.pos], max: [p.a2, p.b2, p.pos + t] };
}

/** Контур панели в её локальной плоскости (z = Thickness): прямоугольник. */
function rectContour(p: FakePanel): { x: number; y: number }[] {
  let w: number, h: number;
  if (p.plane === 'vert') { w = p.a2 - p.a1; h = p.b2 - p.b1; }
  else if (p.plane === 'horiz') { w = p.a2 - p.a1; h = p.b2 - p.b1; }
  else { w = p.a2 - p.a1; h = p.b2 - p.b1; }
  return [
    { x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h },
  ];
}

export interface FakeHostEvents {
  begins: number;
  commits: number;
  reverts: number;
  logs: { level: string; msg: string }[];
}

export function makeFakeHost() {
  const objects: FakeObject[] = [];
  const events: FakeHostEvents = { begins: 0, commits: 0, reverts: 0, logs: [] };
  let materialCurrent = { name: '', t: 0 };
  const fastenerDbFiles: { id: string; bytes: number }[] = [];
  const fasteners: { pos: string; t1: number; t2: number; at: [number, number, number]; drill: number[] }[] = [];
  let fastenerApiPresent = true;
  // Агент читает этот флаг ДО вызова fastener-команд (capability).
  const hostExtra = { fastenersSupported: true };
  const dbGroups: { items: string[] }[] = [{ items: ['Hinge-35\\r100500', 'Runner-300\\r777'] }];

  // Топ-уровень: индексы объектов без parent.
  function topObjects(): FakeObject[] {
    return objects.filter((o) => o.parent === null);
  }

  function throwErr(msg: string): never {
    throw new Error(msg);
  }

  const host = {
    // --- журнал/транзакции ---
    log: (level: string, msg: string) => {
      events.logs.push({ level, msg });
    },
    begin: () => {
      events.begins++;
      // Action.Continue()
    },
    commit: () => {
      events.commits++;
    },
    revert: () => {
      events.reverts++;
      // Откат: fake host выкидывает объекты, созданные после begin().
      // Для простоты тестов revert удаляет ВСЁ, что создано после последнего begin:
      objects.length = host.__baselineAtBegin ?? 0;
    },
    __baselineAtBegin: 0 as number,

    apiVersion: () => 42,

    // --- материал ---
    material: (name: string, t: number) => {
      materialCurrent = { name, t };
    },

    // --- панели ---
    // ВАЖНО: воспроизводим поведение bazisHost() из teril-agent.js — он сам
    // приводит plane тройным тернарником: всё не-vert/non-horiz → front.
    // Fake host эмулирует НАТИВНЫЙ слой, поэтому валидации plane здесь нет.
    panel: (plane: string, a1: number, b1: number, a2: number, b2: number, pos: number, name: string) => {
      const eff = plane === 'vert' ? 'vert' : plane === 'horiz' ? 'horiz' : 'front';
      const p: FakePanel = {
        kind: 'panel', name, plane: eff as FakePanel['plane'],
        a1, b1, a2, b2, pos, thickness: materialCurrent.t, material: materialCurrent.name,
        butts: [], userProps: {}, parent: null,
        contour: [],
      };
      p.contour = rectContour(p);
      objects.push(p);
      return p;
    },

    contourEdges: (p: FakePanel) => {
      const b = fakePanelBounds(p);
      const c = p.contour;
      const n = c.length;
      const edges: { i: number; mid: [number, number, number] }[] = [];
      for (let i = 0; i < n; i++) {
        const A = c[i], B = c[(i + 1) % n];
        const mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2;
        // Локальную середину поднимаем на полтолщины и переводим в мир
        // (identity: локаль совпадает с мировой плоскостью панели).
        let world: [number, number, number];
        if (p.plane === 'vert') world = [p.pos + p.thickness / 2, p.a1 + mx, p.b1 + my];
        else if (p.plane === 'horiz') world = [p.a1 + mx, p.pos + p.thickness / 2, p.b1 + my];
        else world = [p.a1 + mx, p.b1 + my, p.pos + p.thickness / 2];
        edges.push({ i, mid: world });
      }
      void b;
      return edges;
    },

    setButt: (p: FakePanel, elem: number, material: string, t: number, w: number, clip: boolean) => {
      p.butts.push({ elem, material, t, w, clip });
    },

    // --- крепёж ---
    ...hostExtra,
    fastenerDB: (id: string, b64: string) => {
      if (!fastenerApiPresent) throwErr('нет AddFastener');
      const bytes = Buffer.from(b64, 'base64').length;
      if (bytes === 0) throwErr('пустая база');
      fastenerDbFiles.push({ id, bytes });
    },
    fastenerPos: (prefix: string) => {
      for (const g of dbGroups) {
        for (const it of g.items) if (it.indexOf(prefix) === 0) return it;
      }
      throwErr('нет позиции «' + prefix + '»');
    },
    fastener: (pos: string, t1: number, t2: number, offset: number, oz: [number, number, number], oy: [number, number, number], at: [number, number, number], p1: FakePanel, p2: FakePanel) => {
      if (!fastenerApiPresent) throwErr('нет AddFastener');
      if (t1 <= 0 || t2 <= 0) throwErr('нулевая толщина');
      fasteners.push({ pos, t1, t2, at, drill: [objects.indexOf(p1), objects.indexOf(p2)] });
    },

    // --- блоки/сборки ---
    blockBegin: (name: string) => {
      const b: FakeBlock = { kind: 'block', name, userProps: {}, parent: null, children: [] };
      objects.push(b);
      return b;
    },
    blockEnd: () => {
      // Найти последний блок без пары и переподчинить ему всё, что создано
      // после него и ещё без родителя (имитация EndBlock).
      const idx = objects.map((o, i) => ({ o, i })).filter(({ o }) => o.kind === 'block').map(({ i }) => i).pop();
      if (idx === undefined) throwErr('blockEnd без blockBegin');
      const block = objects[idx] as FakeBlock;
      for (let i = idx + 1; i < objects.length; i++) {
        if (objects[i].parent === null) objects[i].parent = idx;
      }
      void block;
    },
    assembly: (name: string, at?: [number, number, number]) => {
      const a: FakeAssembly = { kind: 'assembly', name, at: at ?? null, userProps: {}, parent: null };
      objects.push(a);
      return a;
    },
    adopt: (child: FakeObject, parent: FakeObject) => {
      child.parent = objects.indexOf(parent);
    },
    extrude: (name: string, d: number, len: number, material: string, materialWidth: number | undefined) => {
      void materialWidth;
      const e: FakeExtrude = { kind: 'extrude', name, d, len, material, orientZ: [0, 0, 1], orientY: [0, 1, 0], at: [0, 0, 0], userProps: {}, parent: null };
      objects.push(e);
      return e;
    },

    // --- свойства/удаление ---
    prop: (obj: FakeObject, key: string, value: unknown) => {
      obj.userProps[key] = value;
    },
    topObjects: () => topObjects(),
    objName: (o: FakeObject) => o.name,
    objProp: (o: FakeObject, key: string) => o.userProps[key],
    remove: (o: FakeObject) => {
      const i = objects.indexOf(o);
      if (i < 0) throwErr('повторное удаление');
      // Дети удаляются вместе с родителем (как DeleteObject).
      const doomed = new Set<number>([i]);
      let grew = true;
      while (grew) {
        grew = false;
        objects.forEach((c, ci) => {
          if (c.parent !== null && doomed.has(c.parent) && !doomed.has(ci)) {
            doomed.add(ci);
            grew = true;
          }
        });
      }
      const arr = [...doomed].sort((a, b) => b - a);
      for (const ci of arr) objects.splice(ci, 1);
    },

    // --- сериализация (в формате collect() из teril-agent.js) ---
    serialize: () => {
      const out: Record<string, unknown>[] = [];
      const walk = (idx: number, depth: number) => {
        const o = objects[idx];
        const rec: Record<string, unknown> = {
          name: o.name, type: o.kind === 'panel' ? 'panel' : o.kind === 'block' ? 'group' : o.kind,
          props: { ...(o as FakePanel).userProps }, depth, parent: o.parent,
        };
        if (o.kind === 'panel') {
          const b = fakePanelBounds(o);
          rec.min = [Math.round(b.min[0]), Math.round(b.min[1]), Math.round(b.min[2])];
          rec.max = [Math.round(b.max[0]), Math.round(b.max[1]), Math.round(b.max[2])];
          rec.t = o.thickness;
          rec.material = o.material;
          rec.butts = o.butts.map((bt) => ({ elem: bt.elem, material: bt.material, t: bt.t, w: bt.w, mid: null }));
        }
        out.push(rec);
        for (let ci = 0; ci < objects.length; ci++) {
          if (objects[ci].parent === idx) walk(ci, depth + 1);
        }
      };
      objects.forEach((_, i) => { if (objects[i].parent === null) walk(i, 0); });
      return { objects: out };
    },

    __objects: objects,
    __events: events,
    __fasteners: fasteners,
    __fastenerDbFiles: fastenerDbFiles,
    __setFastenerApi: (v: boolean) => { fastenerApiPresent = v; },
  };
  return host;
}
