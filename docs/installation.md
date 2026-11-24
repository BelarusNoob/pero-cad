# Установка BAZIS AI

Самостоятельный сервер проектирования мебели: чат в БАЗИС-Мебельщик →
бекенд → LLM (OpenCode) → проверенный план → нативные панели в БАЗИС.

## Состав

- **API + worker** (`apps/api`, `apps/worker`) — Fastify, PostgreSQL.
- **Геометрическое ядро** (`packages/geometry`) — канонические координаты,
  расчёт корпусов, формула полок; покрыто fixture BF-001.
- **Протокол v5** (`packages/bazis`) — эмиттер команд + preflight; совместим
  с проверенным интерпретатором `reference/teril-agent.js` (тесты `source`).
- **Агент v6** (`agent/bazis-ai-agent.js`) — рабочая копия: строгая версия,
  строгий `plane`, локальный outbox, без обращений к прежним сервисам.
- **LLM-слой** (`packages/opencode`) — доменные инструменты `furniture_*`
  (deny по умолчанию) и адаптер серверного режима OpenCode.

## Быстрая установка (Windows/Linux, Node 22+, Docker)

```bash
# 1. Зависимости
npm install

# 2. PostgreSQL (порт 5435 на 127.0.0.1)
docker compose -f infra/compose.yaml up -d

# 3. Миграции
npm run db:migrate

# 4. Первое рабочее место (токен печатается ОДИН раз)
npm run bootstrap-admin

# 5. API + встроенный worker (dev-режим)
DEV_EMBED_WORKER=1 npm run dev
```

Проверка: `npm run doctor`.

## Подключение БАЗИС-Мебельщик

1. `npm run agent:build` — собрать `agent/dist/bazis-ai-agent.js`
   (адрес сервера вписывается сборкой; токен — НИКОГДА).
2. Запустить скрипт в БАЗИС (выполнить скрипт из файла).
3. В форме агента ввести токен рабочего места.
4. Диалог: «Создай открытый шкаф 600×720×400, материал 16 мм, одна полка
   посередине, задняя стенка накладная 3 мм» — в модели появляются
   редактируемые панели, объединённые в блок модуля.

## Конфигурация

`.env` (см. `.env.example`): `POSTGRES_*`, `API_PORT`, `MASTER_KEY`,
`OPENCODE_URL`, `PUBLIC_API_URL`, `ADMIN_TOKEN` (для `/admin/*`).

Ключи провайдеров хранятся ТОЛЬКО на сервере; токен рабочего места вводится
в форму агента и хранится в `C:/ProgramData/BazisAI/server.json` на машине
с БАЗИС с ограниченным доступом.

## Тесты

```bash
npm test                 # unit: домен, геометрия, LLM-слой
npm run test:source      # оригинальный teril-agent.js на fake host
npm run test:integration # e2e: HTTP + PostgreSQL + интерпретатор v5/v6
npm run test:fault       # сбои доставки (A10 и др.)
npm run test:native      # BLOCKED_EXTERNAL без стенда БАЗИС (код 2)
```

## Что требует внешних стендов (не считается поддержанным)

| Гейт | Что нужно |
|---|---|
| Калибровка осей БАЗИС | Windows GUI-стенд с лицензией; `agent/calibration` |
| Живой OpenCode Go | ключ `opencode-go` и подтверждение политики использования |
| Присадка (петли/направляющие) | законный файл базы крепежа `.dat` |
| Save/reopen, UIDs | тот же стенд; metadata-persistence НЕ подтверждена —
  v6 честно работает в режиме explicit rebind |

См. `docs/capabilities.md` (что проверено/не проверено) и
`docs/acceptance-report.md` (статусы сценариеv ТЗ).
