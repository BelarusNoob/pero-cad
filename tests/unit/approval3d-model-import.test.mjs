import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tsImport } from 'tsx/esm/api';

const { makeTurn } = await tsImport('../../apps/web/src/approval3d-api.ts', import.meta.url);
const size = [800, 900, 450];
const cabinet = { name: 'Тумба', kind: 'case', size, bands: [{ columns: [{ type: 'drawers', count: 2 }] }] };
const desk = { name: 'Стол', kind: 'desk', size, desk: { support: 'metal' } };
const spec = { name: 'Тумба', size, cabinets: [{ sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }] };
const file = (data, name = 'модель.json') => new File([JSON.stringify(data)], name);
const project = { id: 'cabinet', revision: { id: 'first', canResize: true } };

test('Тип модели определяет содержимое файла, при импорте сохраняются замеры без выбора режима ИИ', async () => {
  const requirements = { width: 800, depth: 450 };
  for (const recipe of [cabinet, desk]) {
    const body = await makeTurn(undefined, '', [], file(recipe, 'spec.json'), true, requirements);
    assert.deepEqual(body, { instruction: '', requirements, importRecipe: recipe });
  }
  assert.deepEqual(await makeTurn(undefined, '', [], file(spec, 'recipe.json')), { instruction: '', importSpec: spec });
});

test('Нельзя подменить выбранную редакцию файлом или потерять фото при импорте', async () => {
  await assert.rejects(makeTurn(project, '', [], file(cabinet)), /нового изделия/);
  await assert.rejects(makeTurn(undefined, '', [new File(['фото'], '1.png')], file(desk)), /без фото/);
});

test('Некорректный файл и смесь двух форматов отклоняются до отправки', async () => {
  for (const data of [null, [], { recipe: cabinet }, { ...cabinet, ...spec }, { ...spec, _approvalRecipe: cabinet },
    { ...cabinet, bands: null }, { ...desk, size: null }]) {
    await assert.rejects(makeTurn(undefined, '', [], file(data)), /spec\.json.*recipe\.json/);
  }
});

test('Три замера одной редакции уходят без фото, содержимого модели и задания в обоих режимах', async () => {
  const requirements = { width: 820.5, height: 930, depth: 495, drawerRows: [1, 1] };
  for (const quick of [false, true]) {
    const body = await makeTurn(project, '  ', [], undefined, quick, requirements);
    assert.deepEqual(JSON.parse(JSON.stringify(body)), { projectId: 'cabinet', baseRevisionId: 'first',
      instruction: '', requirements, ...(quick && { quick: true }) });
  }
});
