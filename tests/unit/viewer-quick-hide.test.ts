import { expect, it } from 'vitest';
import { sceneParts } from '../../apps/web/src/geometry.js';
import type { Panel, Scene, Solid } from '../../apps/web/src/types.js';
import { quickHideParts } from '../../apps/web/src/viewer-quick-hide.js';

function panel(id: string, values: Partial<Panel> = {}): Panel {
  return {
    id, name: id, moduleId: 'cabinet', materialId: 'board', plane: 'xy', min: [0, 0, 0], max: [400, 600, 3], ...values,
  };
}

function solid(id: string, values: Partial<Panel>): Solid {
  return { ...panel(id, values), frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1] },
    geometry: { kind: 'extrusion', height: 20, contours: [] } };
}

function scene(...panels: Panel[]): Scene {
  return { name: 'Шкаф', units: 'mm', panels, modules: [{ id: 'cabinet', name: 'Корпус' }], materials: [
    { id: 'front', name: 'Фасадная плита', kind: 'front', color: '#b2a292', unit: 'м²' },
    { id: 'back', name: 'Тонкая плита', kind: 'back', color: '#b2a292', unit: 'м²' },
    { id: 'glass', name: 'Стекло прозрачное', kind: 'component', color: '#ffffff', unit: 'м²' },
  ] };
}

function visible(model: Scene) {
  return new Set(sceneParts(model).map(part => part.id));
}

it('собирает видимые фасады по роли, материалу и отдельным словам в имени, исключая обстановку и крепёж', () => {
  const model = scene(
    panel('role', { role: 'door' }),
    panel('material', { materialId: 'front' }),
    panel('named', { name: 'ФАСАД-02' }),
    panel('door', { name: 'Дверь № 7' }),
    panel('hidden', { name: 'Фасад 8' }),
    panel('fastener', { name: 'Фасад', role: 'hardware_proxy' }),
    panel('room-furniture', { name: 'Дверь', moduleId: 'room-context' }),
    panel('wall', { name: 'Дверь', role: 'room-wall' }),
    panel('floor', { name: 'Фасад', role: 'room-floor' }),
    panel('false-name', { name: 'Стойка фасадная' }),
  );
  const shown = visible(model);
  shown.delete('hidden');

  expect(quickHideParts(model, shown, undefined)).toEqual({ facades: ['role', 'material', 'named', 'door'], backs: [] });
});

it('находит стекло и заполнение фасадной группы, включая вложенные детали, без соседних стёкол', () => {
  const model = scene(
    panel('glass', { name: 'Стекло матовое', groupId: 'filling' }),
    panel('glass-material', { name: 'Полотно', materialId: 'glass', groupId: 'frame' }),
    panel('explicit-facade-glass', { name: 'Стекло', groupId: 'nested-door' }),
    panel('nearby-glass', { name: 'Стекло', groupId: 'shelves' }),
    panel('without-group', { name: 'Стекло' }),
    panel('unnamed', { name: 'Панель', groupId: 'frame' }),
    panel('hardware', { name: 'Заполнение', groupId: 'frame', role: 'hardware' }),
    panel('other-module', { name: 'Стекло', groupId: 'frame', moduleId: 'island' }),
  );
  model.groups = [
    { id: 'cabinet', name: 'Корпус', moduleId: 'cabinet' },
    { id: 'frame', name: 'Блок 1', moduleId: 'cabinet', parentId: 'cabinet' },
    { id: 'filling', name: 'Вложение', moduleId: 'cabinet', parentId: 'frame' },
    { id: 'shelves', name: 'Полки', moduleId: 'cabinet', parentId: 'cabinet' },
    { id: 'door', name: 'Фасад витрины', moduleId: 'cabinet', parentId: 'cabinet' },
    { id: 'nested-door', name: 'Вставки', moduleId: 'cabinet', parentId: 'door' },
  ];
  model.solids = [
    solid('frame-reference', { name: 'Ал.\u00a0рамка', groupId: 'frame' }),
    solid('profile', { name: 'Рамочный профиль' }),
  ];
  model.previewParts = [{ ...panel('insert', { name: 'Заполнение', groupId: 'filling' }), role: 'component', appearanceEditable: false }];
  const shown = visible(model);
  shown.delete('frame-reference');

  expect(quickHideParts(model, shown, 5)).toEqual({
    facades: ['glass', 'glass-material', 'explicit-facade-glass', 'profile', 'insert'], backs: [],
  });
});

it.each(['Фасад алюминиевый Z-1.b3d', 'Алюминиевый фасад', 'Рамочный фасад'])(
  'собирает профиль и уплотнитель явно названного рамочного фасада «%s»', name => {
    const model = scene(
      panel('glass', { name: 'Стекло', groupId: 'frame-assembly' }),
      panel('room', { name: 'Обстановка', groupId: 'frame-assembly', role: 'room-wall' }),
    );
    model.groups = [
      { id: 'cabinet', name: 'Корпус', moduleId: 'cabinet' },
      { id: 'frame-assembly', name, moduleId: 'cabinet', parentId: 'cabinet' },
      { id: 'profiles', name: 'Профили', moduleId: 'cabinet', parentId: 'frame-assembly' },
      { id: 'generic-facade', name: 'Фасад витрины', moduleId: 'cabinet', parentId: 'cabinet' },
    ];
    model.solids = [
      solid('profile', { name: 'Z-1 профиль', groupId: 'profiles' }),
      solid('seal', { name: 'Уплотнитель для стекла', groupId: 'frame-assembly' }),
      solid('generic-profile', { name: 'Z-1 профиль', groupId: 'generic-facade' }),
    ];
    model.previewParts = [{ ...panel('angle', { name: 'Уголок', groupId: 'profiles' }),
      role: 'fastener', appearanceEditable: false }];

    expect(quickHideParts(model, visible(model), 5)).toEqual({ facades: ['glass', 'profile', 'seal'], backs: [] });
  },
);

it('сравнивает подтверждённую толщину задников с порогом включительно', () => {
  const named = ['Задняя стенка', 'Задник', 'ЗС 1', 'Зад', 'ХДФ', 'ДВП']
    .map((name, index) => panel('named-' + index, { name }));
  const model = scene(
    panel('framed', { role: 'back_panel', max: [400, 600, 90],
      frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1], width: 400, height: 600, thickness: 3 } }),
    panel('legacy', { materialId: 'back', plane: 'yz', min: [2, 0, 0], max: [5, 400, 600] }),
    panel('bent', { name: 'Задник', bend: { center: [0, 0], outerRadius: 500, thickness: 3, startDegrees: 0, arcDegrees: 90 } }),
    ...named,
    panel('thick', { name: 'Задняя стенка', max: [400, 600, 4] }),
    panel('invalid-thickness', { name: 'ДВП', max: [400, 600, 0] }),
    panel('thin-shelf', { name: 'Полка' }),
    panel('not-a-word', { name: 'Позадина' }),
    panel('hidden-back', { role: 'back' }),
  );
  model.previewParts = [{ ...panel('preview', { name: 'Задник' }), role: 'component', appearanceEditable: false }];
  const shown = visible(model);
  shown.delete('hidden-back');

  expect(quickHideParts(model, shown, 2.9).backs).toEqual([]);
  expect(quickHideParts(model, shown, 3).backs).toEqual(['framed', 'legacy', 'bent', ...named.map(part => part.id)]);
});

it('учитывает погрешность вычитания координат старой панели на точной границе', () => {
  const model = scene(
    panel('legacy-at-limit', { role: 'back', plane: 'yz', min: [0.5, 0, 0], max: [0.8, 400, 600] }),
    panel('legacy-above-limit', { role: 'back', plane: 'yz', min: [0.5, 0, 0], max: [0.800001, 400, 600] }),
    panel('framed-above-limit', { role: 'back', frame: {
      origin: [0, 0, 0], rotation: [0, 0, 0, 1], width: 400, height: 600, thickness: 0.300000001,
    } }),
  );

  expect(quickHideParts(model, visible(model), 0.3).backs).toEqual(['legacy-at-limit']);
});

it('использует границы порога 0,1 и 100 мм и сохраняет расчёт фасадов при недопустимом пороге', () => {
  const model = scene(
    panel('low', { role: 'back', max: [400, 600, 0.1] }),
    panel('high', { role: 'back', max: [400, 600, 100] }),
    panel('facade', { role: 'facade' }),
  );
  const shown = visible(model);
  expect(quickHideParts(model, shown, 0.1)).toEqual({ facades: ['facade'], backs: ['low'] });
  expect(quickHideParts(model, shown, 100)).toEqual({ facades: ['facade'], backs: ['low', 'high'] });
  for (const invalid of [undefined, NaN, 0, 0.09, 100.1, Infinity]) {
    expect(quickHideParts(model, shown, invalid)).toEqual({ facades: ['facade'], backs: [] });
  }
  expect(quickHideParts(undefined, shown, 5)).toEqual({ facades: [], backs: [] });
});
