import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const workflow = file => readFile(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), 'utf8');

function job(source, id) {
  const section = new RegExp(`^  ${id}:\\r?\\n((?:^    .*\\r?\\n?|^\\r?\\n)*)`, 'm').exec(source)?.[1];
  assert.ok(section, `В CI отсутствует задание ${id}`);
  return section;
}

test('запускает все части Vitest по одному разу, выделяя PostgreSQL только интеграции', async () => {
  const source = await workflow('checks');
  const unit = job(source, 'unit');
  const integration = job(source, 'integration');
  assert.doesNotMatch(unit, /postgres|services:/iu);
  assert.match(unit, /npm test -- --shard="\$SHARD" --fileParallelism --maxWorkers=2/u);
  assert.match(integration, /services:[\s\S]*postgres:16-alpine/u);
  assert.match(integration, /npm run test:integration -- --shard="\$SHARD" --exclude '\*\*\/e2e-bf001\.test\.ts'/u);
  for (const shards of [unit, integration]) {
    const matrix = /shard: \[([^\]]+)\]/u.exec(shards)?.[1];
    assert.ok(matrix, 'Матрица должна перечислять все части');
    const entries = [...matrix.matchAll(/'(\d+)\/(\d+)'/gu)];
    assert.ok(entries.length > 1, 'Нужны параллельные части');
    assert.deepEqual(entries.map(([, index, count]) => [Number(index), Number(count)]),
      entries.map((_, index) => [index + 1, entries.length]));
  }
});

test('проверяет обе цели TypeScript и использует одну сборку Rust для обеих матриц', async () => {
  const source = await workflow('checks');
  const types = job(source, 'types');
  assert.match(types, /tsc --project scripts\/ci\/tsconfig\.json/u);
  assert.match(types, /npm run typecheck --workspace @bazis\/web/u);
  assert.doesNotMatch(source, /npm run web:typecheck/u);
  const native = job(source, 'native');
  assert.equal((native.match(/cargo \+1\.95 test --locked --release/gu) ?? []).length, 2);
  assert.match(native, /name: cad-native-\$\{\{ github\.run_attempt \}\}/u);
  for (const id of ['unit', 'integration']) {
    assert.match(job(source, id), /needs: native[\s\S]*\$\{\{ needs\.native\.outputs\.artifact \}\}/u);
  }
});

test('пропускает выпуск только после успеха всех проверок', async () => {
  const source = await workflow('checks');
  assert.match(job(source, 'checks'), /needs: \[types, native, unit, integration\]/u);
  assert.match(job(source, 'checks'), /needs\.types\.result == 'success'[\s\S]*needs\.native\.result == 'success'[\s\S]*needs\.unit\.result == 'success'[\s\S]*needs\.integration\.result == 'success'/u);
  for (const channel of ['staging', 'ci']) {
    const caller = await workflow(channel);
    assert.match(job(caller, 'checks'), /uses: \.\/\.github\/workflows\/checks\.yml/u);
    assert.match(job(caller, 'publish'), /needs\.checks\.result == 'success'/u);
  }
});
