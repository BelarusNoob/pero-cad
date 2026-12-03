import { describe, expect, it, vi } from 'vitest';
import { createAssemblyDocumentPlan, createAssemblyDocumentRenderer, renderAssemblyViewSvg } from '../src/assembly-documents.js';
import { line, rectangle } from '../src/contours.js';
import * as glbArtifact from '../src/glb-artifact.js';
import type { GlbArtifact } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import type { Scene, ScenePanel, Vec2 } from '../src/spec.js';

const revision = { id: 'revision-stable', number: 12 };
const orderNote = 'Порядок монтажа не подтверждён.';

function panel(id: string, moduleId: string, x: number, overrides: Partial<ScenePanel> = {}): ScenePanel {
  return {
    id, moduleId, name: id, materialId: 'oak', plane: 'xy', role: 'loose',
    min: [x, 0, 0], max: [x + 100, 100, 18], holes: [], edges: [], ...overrides,
  };
}

function scene(): Scene {
  return {
    name: 'Шкаф <фрагмент> & чертёж', units: 'mm',
    modules: [{ id: 'left', name: 'Тумба' }, { id: 'right', name: 'Тумба' }, { id: 'room-context', name: 'Помещение' }],
    groups: [
      { id: 'root', name: 'Узел', moduleId: 'left' },
      { id: 'inside', name: 'Узел', moduleId: 'left', parentId: 'root' },
      { id: 'other', name: 'Узел', moduleId: 'right' },
    ],
    materials: [{ id: 'oak', name: 'Дуб', kind: 'board', thickness: 18, color: '#bba182', unit: 'м²' }],
    panels: [
      panel('left-base', 'left', 0, { groupId: 'root', sourcePartNumber: '0003' }),
      panel('left-inner', 'left', 120, { groupId: 'inside' }),
      panel('right-base', 'right', 240, { groupId: 'other' }),
      panel('wall', 'room-context', -120, { role: 'room-wall' }),
    ],
    bounds: { min: [-120, 0, 0], max: [340, 100, 18] },
  };
}

function alteredGlb(glb: Buffer, change: (doc: GlbArtifact['doc']) => void) {
  const asset = glbArtifact.readGlbArtifact(glb);
  change(asset.doc);
  const bytes = Buffer.from(JSON.stringify(asset.doc));
  const json = Buffer.alloc(Math.ceil(bytes.length / 4) * 4, 32);
  bytes.copy(json);
  const bin = glb.subarray(asset.start - 8);
  const head = Buffer.from(glb.subarray(0, 20));
  head.writeUInt32LE(head.length + json.length + bin.length, 8);
  head.writeUInt32LE(json.length, 12);
  return Buffer.concat([head, json, bin]);
}

function firstPosition(doc: GlbArtifact['doc'], partId: string) {
  const node = doc.nodes.find(node => node.extras?.partId === partId)!;
  return doc.accessors[doc.meshes[node.mesh!].primitives[0].attributes.POSITION];
}

describe('состав и сборочные виды сохранённой редакции', () => {
  it('проверяет членство по идентификаторам независимо от совпадающих названий', () => {
    const model = scene();
    model.motions = [{ id: 'handle-motion', label: 'Движение', base: 0, kind: 'drawer',
      requiresOpen: ['other-motion'], tracks: [{ type: 'slide', offset: [10, 0, 0], partIds: ['left-inner'] }] }];
    const plan = createAssemblyDocumentPlan(model);
    expect(plan.orderNote).toBe(orderNote);
    expect(plan.scopes.map(scope => scope.key)).toEqual([
      'product', 'module:left', 'module:right', 'group:root', 'group:inside', 'group:other',
    ]);
    const [product, left, right, root, inner] = plan.scopes;
    expect(product.partIds).toEqual(['left-base', 'left-inner', 'right-base']);
    expect(product.views.map(view => [view.key, view.title, view.partIds])).toEqual([
      ['overview', 'Общий вид', product.partIds],
      ['module:left', 'Тумба', ['left-base', 'left-inner']],
      ['module:right', 'Тумба', ['right-base']],
    ]);
    expect(left.views.map(view => view.key)).toEqual(['overview', 'group:inside']);
    expect(right.views.map(view => view.key)).toEqual(['overview']);
    expect(root.partIds).toEqual(['left-base', 'left-inner']);
    expect(inner.partIds).toEqual(['left-inner']);
    expect(root.views.map(view => view.key)).toEqual(['overview', 'group:inside']);
  });

  it('продвигает меньший узел через совпадающие по составу вложенные уровни', () => {
    const model = scene();
    model.modules = model.modules.filter(module => module.id === 'left');
    model.panels = model.panels.filter(part => part.moduleId === 'left');
    model.groups = [
      { id: 'whole', moduleId: 'left', name: 'Всё изделие' },
      { id: 'wrap', moduleId: 'left', parentId: 'whole', name: 'Упаковка группы' },
      { id: 'inner', moduleId: 'left', parentId: 'wrap', name: 'Рабочий узел' },
      { id: 'identical', moduleId: 'left', parentId: 'inner', name: 'Тот же состав' },
    ];
    model.panels[0].groupId = 'wrap';
    model.panels[1].groupId = 'identical';
    const [product, module] = createAssemblyDocumentPlan(model).scopes;
    for (const scope of [product, module]) {
      expect(scope.views.map(view => [view.key, view.partIds])).toEqual([
        ['overview', ['left-base', 'left-inner']], ['group:inner', ['left-inner']],
      ]);
    }
  });

  it('отбрасывает неподтверждённое наследование от другого модуля и по циклу', () => {
    const model = scene();
    model.groups![0].parentId = 'inside';
    model.groups![2].parentId = 'inside';
    const plan = createAssemblyDocumentPlan(model);
    expect(plan.scopes.find(scope => scope.key === 'group:root')?.partIds).toEqual(['left-base']);
    expect(plan.scopes.find(scope => scope.key === 'group:inside')?.partIds).toEqual(['left-inner']);
    expect(plan.scopes.find(scope => scope.key === 'group:other')?.partIds).toEqual(['right-base']);
    expect(plan.scopes.find(scope => scope.key === 'module:right')?.partIds).toEqual(['right-base']);
  });

  it('рисует только выбранные треугольники и сохраняет номер и безопасное имя', () => {
    const model = scene();
    const [product] = createAssemblyDocumentPlan(model).scopes;
    const left = product.views.find(view => view.key === 'module:left')!;
    const svg = renderAssemblyViewSvg(model, makeGlb(model), product, left, { ...revision, number: 1 })!;
    expect(svg).toContain('viewBox="0 0 960 720"');
    expect(svg).toContain('data-revision-id="revision-stable"');
    expect(svg).toContain('Редакция 01');
    expect(svg).toContain('data-part-id="left-base"');
    expect(svg).toContain('data-part-id="left-inner"');
    expect(svg).not.toContain('data-part-id="right-base"');
    expect(svg).not.toContain('data-part-id="wall"');
    expect(svg).toContain('0003');
    expect(svg).toContain(orderNote);
    expect(svg).toContain('Шкаф &lt;фрагмент&gt; &amp; чертёж');
    expect(svg).not.toContain('<фрагмент>');
    expect(renderAssemblyViewSvg(model, makeGlb(model), product, { ...left, partIds: ['right-base'] }, revision))
      .toBeUndefined();
  });

  it('читает GLB и строит индекс деталей один раз для нескольких сборочных видов', () => {
    const model = scene();
    const bytes = makeGlb(model);
    const expectedPlan = createAssemblyDocumentPlan(model);
    const [, left, right] = expectedPlan.scopes;
    const expectedLeft = renderAssemblyViewSvg(model, bytes, left, left.views[0], revision);
    const expectedRight = renderAssemblyViewSvg(model, bytes, right, right.views[0], revision);
    expect(expectedLeft).toContain('data-part-id="left-base"');
    expect(expectedRight).toContain('data-part-id="right-base"');

    const read = vi.spyOn(glbArtifact, 'readGlbArtifact');
    const traverse = vi.spyOn(glbArtifact, 'glbParts');
    try {
      const { plan, render } = createAssemblyDocumentRenderer(model, bytes);
      expect(plan).toEqual(expectedPlan);
      expect(render(left, left.views[0], revision)).toBe(expectedLeft);
      expect(render({ ...left, partIds: [...left.partIds].reverse() }, left.views[0], revision)).toBeUndefined();
      expect(render(right, left.views[0], revision)).toBeUndefined();
      expect(render(right, right.views[0], revision)).toBe(expectedRight);
      expect(read).toHaveBeenCalledTimes(1);
      expect(traverse).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
      traverse.mockRestore();
    }
  });

  it('указывает число неподтверждённых экземпляров во всём изделии на общем листе и листе узла', () => {
    const model = scene();
    const glb = makeGlb(model);
    const [existing] = createAssemblyDocumentPlan(model).scopes;
    expect(renderAssemblyViewSvg(model, glb, existing, existing.views[0], revision)).not.toContain('Крепёж всего изделия');
    model.unresolvedB3dFasteners = 10;
    const plan = createAssemblyDocumentPlan(model);
    expect(plan.unresolvedB3dFasteners).toBe(10);
    const unit = plan.scopes.find(scope => scope.key === 'group:inside')!;
    for (const scope of [plan.scopes[0], unit]) {
      const svg = renderAssemblyViewSvg(model, glb, scope, scope.views[0], revision)!;
      expect(svg).toContain('Крепёж всего изделия без подтверждённой геометрии — 10 экз.');
      expect(svg).toContain(orderNote);
    }
  });

  it('показывает неполноту сохранённой геометрии на общем и модульном сборочных листах', () => {
    const model = { ...scene(), unresolvedB3dSweepBodies: 2, unresolvedB3dBendThickness: 3,
      unresolvedB3dFasteners: 5 };
    const plan = createAssemblyDocumentPlan(model);
    const notes = ['Тела без подтверждённого положения сечения — 2.',
      'Гибы без подтверждённой стороны толщины — 3.'];
    expect(plan.geometryNotes).toEqual(notes);
    const glb = makeGlb(model);
    for (const scope of [plan.scopes[0], plan.scopes.find(scope => scope.key === 'module:left')!]) {
      const svg = renderAssemblyViewSvg(model, glb, scope, scope.views[0], revision)!;
      for (const note of notes) expect(svg).toContain(note);
      expect(svg).toContain('Крепёж всего изделия без подтверждённой геометрии — 5 экз.');
      expect(svg).toContain(orderNote);
    }
  });

  it('передаёт реальный вырез при тех же габаритах и поддерживает открытую поверхность SKP', () => {
    const model = scene(), scope = createAssemblyDocumentPlan(model).scopes.find(scope => scope.key === 'group:inside')!;
    const vertices: Vec2[] = [[0, 0], [100, 0], [100, 25], [35, 25], [35, 100], [0, 100]];
    const enclosed = renderAssemblyViewSvg(model, makeGlb(model), scope, scope.views[0], revision)!;
    model.panels[1].contours = [vertices.map((point, index) => line(point, vertices[(index + 1) % vertices.length]))];
    const shaped = renderAssemblyViewSvg(model, makeGlb(model), scope, scope.views[0], revision)!;
    expect(enclosed.match(/<polygon [^>]+>/gu)).not.toEqual(shaped.match(/<polygon [^>]+>/gu));
    const input = scene();
    input.panels[1].contours = [rectangle(100, 100)];
    const bytes = alteredGlb(makeGlb(input), doc => {
      firstPosition(doc, 'left-inner').count = 3;
      const mesh = doc.nodes.find(node => node.extras?.partId === 'left-inner')!;
      // Первая изометрия смотрит вдоль этой грани.
      mesh.rotation = [0, -Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)];
    });
    const preview: Scene = { ...input, panels: [],
      previewParts: [{ ...input.panels[1], role: 'component', appearanceEditable: false }] };
    const [previewScope] = createAssemblyDocumentPlan(preview).scopes;
    expect(previewScope.partIds).toEqual(['left-inner']);
    expect(renderAssemblyViewSvg(preview, bytes, previewScope, previewScope.views[0], revision))
      .toContain('data-part-id="left-inner"');
  });

  it('отмечает пропуски недоступных и чрезмерных сеток без подстановки прямоугольника', () => {
    const model = scene();
    const [product] = createAssemblyDocumentPlan(model).scopes;
    const left = product.views.find(view => view.key === 'module:left')!;
    const completeGlb = makeGlb(model);
    expect(renderAssemblyViewSvg(model, Buffer.from('glb invalid'), product, left, revision)).toBeUndefined();
    const bytes = alteredGlb(completeGlb, doc => { firstPosition(doc, 'left-base').count = 3_000_000; });
    const partial = renderAssemblyViewSvg(model, bytes, product, left, revision)!;
    expect(partial).toContain('Показано 1 из 2 деталей');
    expect(partial).toContain('data-part-id="left-inner"');
    expect(partial).not.toContain('data-part-id="left-base"');
    const missing = alteredGlb(completeGlb, doc => {
      const selected = doc.nodes.find(node => node.extras?.partId === 'left-inner')!;
      selected.mesh = undefined;
      firstPosition(doc, 'left-base').count = 3_000_000;
    });
    expect(renderAssemblyViewSvg(model, missing, product, left, revision)).toBeUndefined();
  });
});
