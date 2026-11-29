# AGENTS.md — PERO CAD (bazis-ai)

## Контекст

Сайт и сервер проектирования мебели по описанию и эскизу: рабочий сайт
[cad.peromebel.by](https://cad.peromebel.by/). Цепочка: чат → бекенд → LLM
(GLM-5.3-Flash через OpenCode Go) → проверенный план → нативные редактируемые
панели БАЗИС / файл B3D. Реализация ТЗ `BAZIS_AI_Technical_Specification_v1.md`.

- Стек: npm workspaces monorepo (только npm, единый `package-lock.json`),
  Node ≥ 22, TypeScript ESM strict; Fastify 5 (`apps/api`), React 19 + Vite 6
  (`apps/web`), оркестратор (`apps/worker`), Rust-экспортёр
  `crates/b3d-export`, PostgreSQL 16 на `127.0.0.1:5435` (`infra/compose.yaml`),
  Vitest 3 (`vitest.config.ts`: проекты unit / integration / fault / source).
- Слои и их проверка — таблица «Что внутри» в [README](README.md):
  unit / integration / fault / source.
- Обязательно читать: [README](README.md), [план работ](IMPROVEMENTS_PLAN.md),
  [границы честности](docs/capabilities.md), ТЗ;
  CI-контракт — [scripts/ci/README.md](scripts/ci/README.md),
  браузерная приёмка — [scripts/acceptance/README.md](scripts/acceptance/README.md).
- `reference/teril-agent.js` не изменять (оригинал референса v5, SHA-256
  закреплён ТЗ; на нём выполняется проект source).

## GitFlow — 29.11.2026

1. staging → ветка задачи → local → merge staging → staging-приёмка → merge main.
   Ветка — от свежего `origin/staging` после fetch. Чужие правки сохранять;
   для параллельной работы — отдельный worktree.
2. Имя: `feature/N`, `bugfix/N`, `hotfix/N`; N — положительное целое.
   Нумерация общая и последовательная: №1 → №2 для всех типов. Номер согласовать
   по [плану работ](IMPROVEMENTS_PLAN.md) и refs; перед созданием следующей
   ветки сверять номер с таблицей плана и `git branch -a`.
   `codex/` и текстовые slug запрещены.
3. Одна ветка — одна малая атомарная задача. Если запрошено много изменений —
   сначала составить план, разбить работу на последовательные номерные задачи
   в [IMPROVEMENTS_PLAN.md](IMPROVEMENTS_PLAN.md), затем выполнять их по веткам
   по очереди. Незавершённое держать вне staging; hotfix идёт тем же путём.
4. TDD: сначала тесты ожидаемого поведения, затем реализация.
   1) согласовать объём задачи и номер в плане; 2) написать тесты и получить
   содержательный RED — падение из-за отсутствующего поведения; 3) реализовать,
   получить GREEN, выполнить рефакторинг; 4) локальные проверки, merge в
   staging, приёмка. Уровень тестов — по таблице слоёв README; тесты располагать
   рядом с существующими (`packages/*/tests`, `tests/unit`, `tests/integration`,
   `tests/fault`).
5. Коммиты в ветке задачи — локально, короткое императивное сообщение
   по-русски с номером задачи (например, «Внедрить номерные ветки GitFlow
   №1»). Push ветки задачи и merge в staging — после локальных проверок.
   Перенос staging → main — только по прямому указанию владельца.
   Чужие/несвязанные файлы и секреты не включать.
6. Merge задачи в staging — обычный merge с историей; squash, cherry-pick и
   перенос копированием файлов запрещены. После merge принимать staging:
   CI зелёный, поведение проверено на точной ревизии. Push/build/исходники не
   заменяют приёмку. Исправления — в ветке задачи, затем повтор
   local → merge → staging.
7. Выпуск — `git merge --ff-only` staging в main по прямому указанию
   владельца. Если FF невозможен — обычный merge main в staging, разрешение
   конфликтов и повтор staging-приёмки. Историю не переписывать; force-push и
   reset ветки к другой запрещены. После выпуска main/staging имеют одинаковые
   SHA и содержимое; deployment (site, образы, миграции) подтвердить отдельно.
8. Субагенты не выполняют самостоятельного переноса в main; push staging и
   merge координирует основной агент после независимого review.

## Проверки

- Из корня: `npm run test` (unit), `npm run test:integration` (реальный HTTP +
  PostgreSQL — сначала `docker compose -f infra/compose.yaml up -d`),
  `npm run test:source`, `npm run test:fault`, `npm run test:all`,
  `npm run typecheck`, `npm run web:typecheck`, `npm run smoke`.
- Проекты Vitest делят одну БД (`fileParallelism: false`) — тесты не
  параллелить.
- `npm run test:native` — только на Windows GUI-стенде с лицензией; в обычном
  окружении код 2 — норма, фиксируется как BLOCKED_EXTERNAL, не «упало».
- Границы честности: неизвестное не выдаётся за поддержку; BLOCKED_EXTERNAL
  (нативный БАЗИС, live OpenCode Go, `.dat`-база крепежа) — фиксировать,
  а не имитировать ([docs/capabilities.md](docs/capabilities.md)).
- DI/build не заменяют DB/runtime/визуальную приёмку; UI смотреть в браузере
  ([локальный сайт](docs/local-site.md)).
- Итог проверок задачи фиксировать в столбце «Результат» таблицы
  [IMPROVEMENTS_PLAN.md](IMPROVEMENTS_PLAN.md) достоверно, не отмечать
  приёмку выполненной заранее.

## Разработка

- Только npm; версии зависимостей без необходимости не обновлять.
  TS strict, без необоснованного `any`.
- UI и содержательные комментарии — по-русски. Смета — в BYN.
- Схема БД: `packages/storage/migrations` — нумерованные SQL-миграции;
  изменять только в рамках согласованной задачи.
- Секреты — в ignored env (`.env.local`); примеры обезличивать, живые
  значения не выводить. `evidence/`, чужие артефакты приёмки и owner-документы
  сохранять; рабочие токены/данные не коммитить.
- Локальный запуск: `npm install`, `docker compose -f infra/compose.yaml up -d`,
  `npm run db:migrate`, `DEV_EMBED_WORKER=1 npm run dev` (http://127.0.0.1:8787),
  `npm run web:start` для внутреннего сайта.
