import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MotionSettings } from '../../apps/web/src/MotionSettings.js';
import type { Panel, Part, Scene } from '../../apps/web/src/types.js';

vi.mock('../../apps/web/src/Dialog.js', () => ({
  Dialog: ({ children }: { children: ReactNode }) => children,
}));

const front: Panel = { id: 'b3d-105', name: 'Фасад', moduleId: 'case', groupId: 'b3d-104', role: 'front',
  materialId: 'board', plane: 'xy', min: [0, 0, 0], max: [180, 110, 18] };
const runner: Part = { id: 'b3d-112', name: 'Промежуточная направляющая', moduleId: 'case', groupId: 'b3d-108',
  materialId: 'metal', min: [24, 0, 16], max: [28, 8, 312] };
const fixedRunner = { ...runner, id: 'b3d-110', name: 'Неподвижная направляющая' };
const motionId = 'import-motion-b3d-104';
const scene: Scene = {
  units: 'mm', name: 'Контрольный ящик', modules: [{ id: 'case', name: 'Корпус' }], materials: [], panels: [front],
  previewParts: [runner, fixedRunner].map(part => ({ ...part, role: 'component', source: 'b3d', appearanceEditable: false })),
  groups: [
    { id: 'b3d-100', name: 'Корпус', moduleId: 'case' },
    { id: 'b3d-104', name: 'Ящик', moduleId: 'case', parentId: 'b3d-100' },
    { id: 'b3d-108', name: 'Направляющие', moduleId: 'case', parentId: 'b3d-100' },
  ],
  motions: [{ id: motionId, label: 'Ящик', kind: 'drawer', base: 0, tracks: [
    { type: 'slide', partIds: [front.id], offset: [0, 0, -300] },
    { type: 'slide', partIds: [runner.id], offset: [0, 0, -150] },
  ] }],
  estimatedMotionIds: [motionId],
};

function settings(part: Part) {
  return renderToStaticMarkup(createElement(MotionSettings, {
    part, scene, motionId, busy: false, onClose: vi.fn(), onSave: vi.fn(),
  }));
}

it('предлагает настроить движение ящика при выборе подвижной направляющей из соседней группы', () => {
  const markup = settings(runner);
  expect(markup).toContain('<option value="b3d-104" selected="">Группа «Ящик»</option>');
  expect(markup).toMatch(/Ход выдвижения<input[^>]+value="300"/u);
});

it('игнорирует ID движения для неподвижной направляющей из той же группы', () => {
  const markup = settings(fixedRunner);
  expect(markup).toContain('<option value="b3d-110" selected="">Деталь «Неподвижная направляющая»</option>');
  expect(markup).not.toContain('value="b3d-104"');
});
