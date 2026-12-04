import { expect, it } from 'vitest';
import { hideGroupLabel, toggleHideGroup } from '../../apps/web/src/viewer-hide-groups.js';

const parents = new Map<string, string | undefined>([
  ['cabinet', undefined],
  ['left-door', 'cabinet'],
  ['right-door', 'cabinet'],
  ['handle', 'left-door'],
  ['hinge', 'right-door'],
  ['island', undefined],
]);
const names = new Map([
  ['cabinet', 'Шкаф'],
  ['left-door', 'Левый фасад'],
  ['right-door', 'Правый фасад'],
  ['handle', 'Ручка'],
]);

it('повторным выбором снимает отметку, оставляя исходный набор и другие группы', () => {
  const selected = new Set(['left-door', 'island']);
  const next = toggleHideGroup(selected, 'left-door', parents);
  expect([...next]).toEqual(['island']);
  expect([...selected]).toEqual(['left-door', 'island']);
});

it('добавляет соседнюю группу, сохраняя выбор из другого блока', () => {
  const selected = new Set(['left-door', 'island']);
  expect([...toggleHideGroup(selected, 'right-door', parents)]).toEqual(['left-door', 'island', 'right-door']);
});

it('заменяет выбранного предка вложенной группой', () => {
  const selected = new Set(['cabinet', 'island']);
  expect([...toggleHideGroup(selected, 'handle', parents)]).toEqual(['island', 'handle']);
});

it('заменяет родителем всех его выбранных потомков', () => {
  const selected = new Set(['left-door', 'hinge', 'island']);
  expect([...toggleHideGroup(selected, 'cabinet', parents)]).toEqual(['island', 'cabinet']);
});

it('при переходе к родителю сохраняет отметки в соседней ветке', () => {
  const selected = new Set(['handle', 'right-door']);
  expect([...toggleHideGroup(selected, 'left-door', parents)]).toEqual(['right-door', 'left-door']);
});

it('показывает путь группы от корня до выбранного узла', () => {
  expect(hideGroupLabel('handle', parents, names)).toBe('Шкаф / Левый фасад / Ручка');
  expect(hideGroupLabel('cabinet', parents, names)).toBe('Шкаф');
});

it('использует ID для отсутствующего имени и останавливается при пропущенной связи', () => {
  const incomplete = new Map<string, string | undefined>([['left-door', 'unknown-parent']]);
  expect(hideGroupLabel('left-door', incomplete, names)).toBe('unknown-parent / Левый фасад');
  expect(hideGroupLabel('unknown-group', parents, names)).toBe('unknown-group');
  expect(hideGroupLabel('island', parents, names)).toBe('island');
});

it('заканчивает обход циклической иерархии без повторения узлов', () => {
  const cyclic = new Map([['a', 'b'], ['b', 'a']]);
  expect(hideGroupLabel('a', cyclic, new Map([['a', 'А'], ['b', 'Б']]))).toBe('Б / А');
  expect([...toggleHideGroup(new Set(['b', 'island']), 'a', cyclic)]).toEqual(['island', 'a']);
});
