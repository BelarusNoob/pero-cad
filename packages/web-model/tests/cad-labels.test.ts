import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseCadLabelKey } from '../src/cad-label-key.js';
import { createCadOffcutLabels, createCadPartLabels } from '../src/cad-labels.js';
import { rectangle } from '../src/contours.js';
import { validateCuttingPlan } from '../src/cutting-layout.js';
import type { CuttingDraft, CuttingSettings, CuttingSource } from '../src/cutting-types.js';
import type { Scene, ScenePanel } from '../src/spec.js';

const projectId = 'c0ffee00-1000-4000-8000-000000000001';
const revisionId = 'c0ffee00-1000-4000-8000-000000000002';
const nextRevision = 'c0ffee00-1000-4000-8000-000000000003';
const anotherProject = 'c0ffee00-1000-4000-8000-000000000004';
const tokenId = 'a0b1c2d3e4f56789a0b1c2d3e4f56789';
const key = (prefix: 'p' | 'o', id = tokenId) => `${prefix}.${projectId}.${revisionId}.${id}`;
const fingerprint = (values: (string | number)[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32);

function panel(id: string, values: Partial<ScenePanel> = {}): ScenePanel {
  return { id, name: 'Панель', moduleId: 'module', materialId: 'oak', role: 'loose', plane: 'xy',
    min: [0, 0, 0], max: [400, 600, 18], holes: [], edges: [], ...values };
}

function model(panels: ScenePanel[]): Scene {
  return {
    name: 'Контроль', units: 'mm', panels,
    modules: [{ id: 'module', name: 'Модуль' }],
    groups: [{ id: 'assembly', moduleId: 'module', name: 'Точный узел' }],
    materials: [{ id: 'oak', name: 'Плита дуб', color: '#b2a292', unit: 'м²', kind: 'board', thickness: 18 }],
    bounds: { min: [0, 0, 0], max: [400, 600, 18] },
  };
}

function cutting(stockHeight = 1204): { source: CuttingSource; draft: CuttingDraft } {
  const source: CuttingSource = { excluded: [], notes: [], previewOnly: false, parts: [1, 2].map(number => ({
    partId: 'piece/' + number, name: 'Деталь', number: String(number), materialId: 'oak', materialName: 'Плита дуб',
    widthMm: 64, heightMm: 1204, thicknessMm: 18, blankOnly: false,
  })) };
  const settings: CuttingSettings = {
    allowanceMm: 0, kerfMm: 3, trimMm: 0, minOffcutMm: 20, grainByPart: {},
    stock: [{ id: 'stock/1', label: 'Складской остаток', kind: 'offcut', materialId: 'oak', thicknessMm: 18,
      widthMm: 131, heightMm: stockHeight, quantity: 2, grain: 'y' }],
  };
  const plan = validateCuttingPlan(source, settings, [1, 2].map(copy => ({
    partId: 'piece/' + copy, stockId: 'stock/1', copy, xMm: 0, yMm: 0, rotation: 0,
  })));
  return { source, draft: { version: 3, settings, plan } };
}

describe('ключи QR-бирок CAD', () => {
  it('принимает только полный канонический ключ в нижнем регистре', () => {
    expect(parseCadLabelKey(key('p'))).toEqual({ kind: 'part', projectId, revisionId, id: tokenId });
    expect(parseCadLabelKey(key('o'))).toEqual({ kind: 'offcut', projectId, revisionId, id: tokenId });
    for (const invalid of [undefined, null, 123, '',
      key('p') + '\n', ' ' + key('p'), key('p').toUpperCase(), key('p', tokenId.toUpperCase()),
      key('p').replace(projectId, projectId.toUpperCase()), key('p', tokenId.slice(0, 31)),
      key('p', tokenId + '0'), key('p', 'f'.repeat(31) + 'g'), key('p').replace('.', '%2E'),
      key('p').replace(projectId, projectId.replaceAll('-', '')), key('p').replace(/^p/u, 'r'),
      key('p') + '?access=1', `/label/${key('p')}`]) {
      expect(parseCadLabelKey(invalid)).toBeUndefined();
    }
  });

  it('сохраняет точную идентичность детали, авторский номер и локальный размер в редакции', () => {
    const partId = 'узел/длинное-обозначение/'.repeat(12) + 'финальная-деталь';
    const first = panel(partId, { sourcePartNumber: '0007', groupId: 'assembly',
      frame: { origin: [400, 0, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], width: 600, height: 400, thickness: 18 },
      contours: [rectangle(600, 400)],
    });
    const another = panel('same-number', { sourcePartNumber: '0007' });
    const base = model([first, another]);
    const [label, repeatedNumber] = createCadPartLabels(base, projectId, revisionId);
    const expected = fingerprint([projectId, revisionId, partId]);
    expect(label).toEqual({ kind: 'part', key: key('p', expected), partId,
      name: first.name, number: '0007', groupName: 'Точный узел', sizeMm: [600, 400, 18], drawingAvailable: true });
    expect(repeatedNumber.number).toBe('0007');
    expect(repeatedNumber.key).not.toBe(label.key);
    expect(createCadPartLabels(model([another, { ...first, name: 'Новое название' }]), projectId, revisionId)
      .find(item => item.partId === partId)?.key).toBe(label.key);
    expect(createCadPartLabels(base, projectId, nextRevision)[0].key).not.toBe(label.key);
    expect(createCadPartLabels(base, anotherProject, revisionId)[0].key).not.toBe(label.key);
    expect(createCadPartLabels(base, projectId.toUpperCase(), revisionId.toUpperCase())[0].key).toBe(label.key);
  });

  it('выдаёт бирки деталей просмотра SketchUp без габаритов заготовки или чертежей', () => {
    const preview: Scene = { ...model([]),
      previewParts: [{ ...panel('skp-part/long', { groupId: 'assembly' }), role: 'component', appearanceEditable: false }] };
    expect(createCadPartLabels(preview, projectId, revisionId)).toEqual([{
      kind: 'part', partId: 'skp-part/long', number: '1', name: 'Панель', groupName: 'Точный узел',
      drawingAvailable: false, key: key('p', fingerprint([projectId, revisionId, 'skp-part/long'])),
    }]);
  });

  it('использует порядковые номера модели и не привязывает деталь к чужой группе', () => {
    const base = model([panel('wall', { moduleId: 'room-context', role: 'room-wall' }), panel('outline-missing', { contours: [] })]);
    base.solids = [{ id: 'fitting', name: 'Опора', moduleId: 'second', groupId: 'assembly', materialId: 'oak',
      min: [0, 0, 0], max: [10, 10, 10], frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1] },
      geometry: { kind: 'extrusion', height: 10, contours: [rectangle(10, 10)] } }];
    const labels = createCadPartLabels(base, projectId, revisionId);
    expect(labels.map(label => [label.partId, label.number, label.drawingAvailable])).toEqual([
      ['outline-missing', '2', false], ['fitting', '3', false],
    ]);
    expect(labels[1]).not.toHaveProperty('groupName');
  });

  it('различает два подтверждённых остатка 64 × 1204 по экземпляру и версии карты', () => {
    const { source, draft } = cutting();
    const labels = createCadOffcutLabels(source, draft, projectId, revisionId);
    expect(labels).toEqual([1, 2].map(copy => ({
      kind: 'offcut', number: String(copy), stockLabel: 'Складской остаток', materialName: 'Плита дуб',
      sizeMm: [64, 1204, 18], grain: 'y', cuttingVersion: 3,
      key: key('o', fingerprint([projectId, revisionId, 3, 'stock/1', copy, 0])),
    })));
    expect(labels[0].key).not.toBe(labels[1].key);
    expect(createCadOffcutLabels(source, { ...draft, version: 4 }, projectId, revisionId).map(label => label.key))
      .not.toEqual(labels.map(label => label.key));
    expect(createCadOffcutLabels(source, draft, projectId, nextRevision).map(label => label.key))
      .not.toEqual(labels.map(label => label.key));
  });

  it('различает прямоугольники одного листа и пропускает неподтверждённое размещение', () => {
    const { source, draft } = cutting(1307);
    const [checked, unchecked] = draft.plan.sheets;
    expect(checked.offcuts).toHaveLength(2);
    expect(unchecked.offcuts).toHaveLength(2);
    unchecked.offcutsConfirmed = false;
    const labels = createCadOffcutLabels(source, draft, projectId, revisionId);
    expect(labels.map(label => label.key)).toEqual([0, 1].map(index =>
      key('o', fingerprint([projectId, revisionId, 3, 'stock/1', 1, index]))));
    expect(labels.map(label => label.sizeMm)).toEqual(checked.offcuts.map(rectangle => [rectangle.widthMm, rectangle.heightMm, 18]));
  });
});
