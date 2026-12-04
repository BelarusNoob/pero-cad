import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

const part = (id: string, name: string, groupId?: string, sourcePartNumber?: string, role?: string) => ({
  id, name, groupId, sourcePartNumber, role, moduleId: 'shared', materialId: 'm',
  min: [0, 0, 0] as [number, number, number], max: [10, 10, 10] as [number, number, number], plane: 'xy' as const,
});

it('включает дерево деталей и передаёт подсветку крепежа в 3D', async () => {
  const source = await readFile(new URL('../../apps/web/src/ModelView.tsx', import.meta.url), 'utf8');
  expect(source.includes('<PartTree')).toBe(true);
  expect(source).toContain('Подсветить крепёж');
  expect(source).toContain('setFastenerHighlight');
});

it('различает совпадающие ID модуля и группы, сохраняет номера в фильтре и раскрывает родителей', async () => {
  const { buildPartTree, filterPartTree } = await import('../../apps/web/src/part-tree.js');
  const scene = {
    name: 'Шкаф', units: 'mm' as const, materials: [],
    modules: [{ id: 'shared', name: 'Корпус' }],
    groups: [{ id: 'shared', moduleId: 'shared', name: 'Группа' }, { id: 'nested', moduleId: 'shared', name: 'Дочерняя', parentId: 'shared' }],
    panels: [part('a', 'Деталь [А]', 'nested', '014'), part('b', 'Деталь Б', 'shared')],
  };
  const tree = buildPartTree(scene);
  const result = filterPartTree(tree, '№014');
  expect(result.nodes).toMatchObject([{ value: 'module:shared', children: [
    { value: 'group:shared', children: [{ value: 'group:nested', children: [{ value: 'part:a', number: '014' }] }] },
  ] }]);
  expect(result.expanded).toMatchObject({ 'module:shared': true, 'group:shared': true, 'group:nested': true });
  expect(filterPartTree(tree, '[А]').nodes).toEqual(result.nodes);
  const fallback = filterPartTree(tree, '#2');
  expect(fallback.nodes[0].children?.[0].children).toMatchObject([{ value: 'part:b', number: '2' }]);
});

it('использует исходный номер с нулями или порядковый номер для дерева и 3D', async () => {
  const { displayPartNumber } = await import('../../apps/web/src/part-tree.js');
  expect(displayPartNumber({ sourcePartNumber: ' 0014 ' }, 3)).toBe('0014');
  expect(displayPartNumber({ sourcePartNumber: '0' }, 3)).toBe('0');
  expect(displayPartNumber({ sourcePartNumber: '  ' }, 3)).toBe('3');
  expect(displayPartNumber({}, 12)).toBe('12');
});

it('разрывает циклы групп, сохраняет детали старых сцен и выделяет крепёж только по роли', async () => {
  const { buildPartTree, fastenerPartIds } = await import('../../apps/web/src/part-tree.js');
  const panels = [part('f', 'Винт', 'a', undefined, 'fastener'), part('m', 'Крепёж', 'b', undefined, 'component'),
    part('p', 'Направляющая', 'missing', undefined, 'hardware_proxy')];
  const tree = buildPartTree({
    name: 'ИМПОРТ', units: 'mm', materials: [], modules: [],
    groups: [{ id: 'a', moduleId: 'shared', name: 'A', parentId: 'b' }, { id: 'b', moduleId: 'shared', name: 'B', parentId: 'a' }],
    panels,
  });
  expect(tree[0].children?.map(item => item.value)).toEqual(['group:a', 'group:b', 'part:p']);
  expect(fastenerPartIds(panels)).toEqual(['f', 'p']);
});
