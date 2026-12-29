import assert from 'node:assert/strict';
import { it } from 'vitest';
import { makeTurn } from '../../apps/web/src/approval3d-api.js';

const round = { kind: 'round', name: 'Тумба', size: [475, 814, 475], drawerCount: 3, handle: 'knob' };

function importFile(value: unknown) {
  const file = new File([JSON.stringify(value)], 'модель.json');
  return makeTurn(undefined, '', [], file, true);
}

it('передаёт рецепт круглой тумбы для дальнейших правок без выбора режима ИИ', async () => {
  assert.deepEqual(await importFile(round), { instruction: '', importRecipe: round });
});

it('до отправки отклоняет смешанные файлы, неполный рецепт и неизвестный тип', async () => {
  for (const extra of [
    { parts: [] }, { cabinets: [] }, { recipe: round }, { _approvalRecipe: round },
    { bands: [] }, { desk: {} }, { drawerCount: undefined }, { kind: 'unknown' },
  ]) {
    await assert.rejects(importFile({ ...round, ...extra }), /spec\.json.*recipe\.json/);
  }
});
