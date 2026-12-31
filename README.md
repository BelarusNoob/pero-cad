# PERO CAD — конструктор мебели и клиентское согласование

Новая версия PERO CAD доступна для тестирования на [cad-staging.peromebel.by](https://cad-staging.peromebel.by/). Сотрудник входит по приглашению и выбирает один из двух режимов.

- **Загрузить модель.** Открыть B3D или SKP в 3D и опубликовать выбранную редакцию. Клиент по ссылке может менять разрешённые декоры и оставлять комментарии к деталям. Владелец управляет доступом и видит историю обзорных редакций.
- **Создать проект.** Задать прямоугольное помещение и проёмы, расставить кухонные блоки вручную или применить проверенное предложение ИИ. Сохранённая кухня открывается в 3D, доступна для согласования и скачивается в редактируемом B3D.

Старые проекты по описанию и эскизу со своими редакциями и выгрузками доступны в **Архиве проектов**. Рабочий сайт команды — [cad.peromebel.by](https://cad.peromebel.by/).

Проверки выпуска описаны в [CI](scripts/ci/README.md) и [сквозной приёмке](scripts/acceptance/README.md). Помощник использует GLM‑5.3‑Flash через серверный OpenCode Go. Профили OpenAI в «Мебели по фото» обращаются к `api.openai.com` только через ретранслятор на VPS: зачем он нужен, как устроен, как встроен в приложение и как с ним работать — [OPENAI_RELAY.md](OPENAI_RELAY.md).

Правила разработки для агентов и людей: [AGENTS.md](AGENTS.md) — GitFlow с номерными ветками `feature/N` / `bugfix/N` / `hotfix/N` и TDD; очередь задач — [IMPROVEMENTS_PLAN.md](IMPROVEMENTS_PLAN.md). Правила владельца в AGENTS.md имеют приоритет над историческими указаниями в документах и QA-скриптах.

## Локальный сайт PERO

Для проверки нового проекта откройте [локальный сайт](http://127.0.0.1:8787/). Rust-экспортёр в Linux-контейнере собирает мебельные панели для БАЗИС-Мебельщика 10.6.

```sh
npm run web:setup
npm run web:start
```

Порядок входа, подключение OpenCode Go, источники цен для прежних проектов, примеры скачиваемых файлов и нативные проверки описаны в [руководстве локального сайта](docs/local-site.md). Далее описан сервер и агент прежней инженерной автоматизации.

Чат в **БАЗИС-Мебельщик** → собственный бекенд → LLM (OpenCode runtime) →
проверенный план → **нативные редактируемые панели** в БАЗИС.

Реализация ТЗ `BAZIS_AI_Technical_Specification_v1.md`. Оригинал референса
хранится в `reference/teril-agent.js` (не изменяется; SHA-256 совпадает с ТЗ).

## Что внутри

| Слой | Путь | Проверено |
|---|---|---|
| Контракты v5/v6, канонический SHA-256 | `packages/contracts` | unit |
| Геометрическое ядро: канонические оси, полки, корпус, BF-001 | `packages/geometry` | unit + property |
| Домен: FurnitureSpec, TurnPlan, reducer, ownership keys | `packages/domain` | unit |
| Каталог материалов/кромок/профилей | `packages/catalogs` | unit |
| Валидация spec/сцены | `packages/validation` | unit |
| v5-эмиттер, RefAllocator, preflight, readback | `packages/bazis` | source (на ОРИГИНАЛЬНОМ teril-agent.js) |
| PostgreSQL: 24 таблицы ТЗ, миграции, outbox, job leasing | `packages/storage` | integration |
| API (Fastify): v5-совместимость в корне + v6 `/api/v1/*` + admin | `apps/api` | integration |
| Worker: TurnOrchestrator, компиляция плана, verify, recovery | `apps/worker` | integration + fault |
| LLM: доменные tools `furniture_*` (deny default), OpenCode-адаптер | `packages/opencode` | unit (fake runtime по HTTP) |
| Агент v6 (ES5, один файл, для БАЗИС) | `agent/bazis-ai-agent.js` | integration (node:vm + HTTP) |

## Быстрый старт

```bash
npm install
docker compose -f infra/compose.yaml up -d   # PostgreSQL 16 на 127.0.0.1:5435
npm run db:migrate
npm run bootstrap-admin                      # токен рабочего места (один раз)
DEV_EMBED_WORKER=1 npm run dev               # API+worker: http://127.0.0.1:8787
```

Дымовой прогон всей цепочки (без БАЗИС/Go): `npm run smoke`.

Подключение БАЗИС: `npm run agent:build` → выполнить
`agent/dist/bazis-ai-agent.js` в БАЗИС-Мебельщике → ввести токен → писать
просьбы в чат. Подробно: `docs/installation.md`.

## Тесты

```bash
npm run test:all        # 36 тестов: unit + source + integration + fault
```

- **source** — команды эмиттера исполняет НЕИЗМЕНЁННЫЙ интерпретатор
  `reference/teril-agent.js` в `node:vm` на fake host (допустимо ТЗ, п.20);
- **integration** — реальный HTTP + реальный PostgreSQL: сессия → ход →
  компиляция → long-poll → сборка → readback → SUCCEEDED;
- **fault** — потеря result после commit (A10), идемпотентность,
  payloadHash-гейт, revert.

## Границы честности (BLOCKED_EXTERNAL — не «поддержано»)

Нет в этом окружении — и это зафиксировано, а не сымитировано:

1. **Нативный БАЗИС** — калибровка осей, живой BF-001, save/reopen: нужен
   Windows GUI-стенд с лицензией (`npm run test:native` возвращает код 2).
2. **OpenCode Go** — нужен ключ провайдера; контракт адаптера проверен против
   локального fake runtime, фиктивных ответов система не даёт (USE_POLICY_UNCONFIRMED).
3. **Присадка** — нужен законный файл базы крепежа `.dat`.

См. `docs/capabilities.md`, `docs/acceptance-report.md`.

## Статусы требований ТЗ

Выполнено и проверено: REQ-001/002 (создание и изменение BF-001 с сохранением
чужих объектов), v5-совместимость (раздел 11), команды и preflight (раздел 12),
домен (13), геометрия BF-001 (14), outbox/идемпотентность (15.4), v6-агент
(15.2–15.5), доменные tools и права (7.4–7.5), хранение (18), диагностика (21),
приёмка A01–A03, A10, A12, A16, A18–A20 (раздел 24).

Открытые внешние гейты: live Go (REQ-003 полностью), нативная калибровка
(14.1), петли (17.3), metadata persistence после save/reopen (15.3 —
v6 честно держит explicit rebind).
