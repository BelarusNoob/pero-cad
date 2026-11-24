import { defineConfig } from 'vitest/config';

// Проекты: unit (чистая логика), source (оригинальный teril-agent.js на fake
// host — проверка совместимости команд v5), integration (реальные
// API+worker+PostgreSQL+fake БАЗИС поверх HTTP), fault (сбои доставки).
export default defineConfig({
  test: {
    // Все проекты делят один PostgreSQL: файлы и наборы идут строго
    // последовательно, иначе TRUNCATE соседей ломает-state.
    fileParallelism: false,
    maxWorkers: 1,
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['packages/*/tests/**/*.test.ts', 'tests/unit/**/*.test.ts'],
          exclude: ['**/node_modules/**', 'packages/bazis/tests/source/**'],
        },
      },
      {
        test: {
          name: 'integration',
          environment: 'node',
          testTimeout: 120000,
          hookTimeout: 120000,
          fileParallelism: false,
          include: ['tests/integration/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'fault',
          environment: 'node',
          testTimeout: 120000,
          fileParallelism: false,
          include: ['tests/fault/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'source',
          environment: 'node',
          include: ['packages/bazis/tests/source/**/*.test.ts', 'tests/native-bazis/**/*.test.ts'],
        },
      },
    ],
  },
});
