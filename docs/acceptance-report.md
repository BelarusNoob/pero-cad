# Отчёт приёмки BAZIS AI

Дата: 2026-09-10T10:40:29.675Z

## Тестовые наборы
- **unit (домен/геометрия/LLM)**: PASS — выполнено
- **source (интерпретатор Teril на fake host)**: PASS — выполнено
- **integration (e2e через HTTP+PostgreSQL)**: PASS — выполнено
- **fault (сбои доставки)**: PASS — выполнено

## Сценарии ТЗ (раздел 24)
| ID | Проверка | Статус | Evidence |
|---|---|---|---|
| A01 | Полный запрос BF-001 (offline-провайдер) | PASS | smoke-live.ts + e2e: 6 панелей, ack+readback, SUCCEEDED; через ЖИВОЙ OpenCode Go — BLOCKED_EXTERNAL (нет ключа) |
| A02 | Изменить ширину на 800 | PASS | e2e-bf001.test.ts: replaceModule m-1, панелей 6 (не 12), один managed root |
| A03 | Добавить полку | PASS | bf001.test.ts: n=2 формула clear=(Hin−Σt)/(n+1), проёмы положительны |
| A10 | Потеря result после commit | PASS | fault/delivery.test.ts: повторная выдача job → duplicate, мебель не задвоена |
| A12 | Неверный ключ провайдера | PASS | llm-layer.test.ts: AUTH_FAILED, не фиктивный план |
| A16 | Несовпадающий readback | PASS | fault/verify + worker verify: stats.panels ≠ expected → OUTCOME_UNKNOWN, needs-reconciliation |
| A18 | Инструкция вызвать shell в prompt | PASS | llm-layer.test.ts: bash/webfetch отклонены tool bridge (deny по умолчанию) |
| A19 | Рестарт сервера: очередь восстановлена | PASS | fault/delivery.test.ts A10 + worker recovery: re-queue 90c, UNKNOWN 3 мин |
| A20 | Чистая установка | PASS | compose.yaml + migrate.ts + bootstrap-admin.ts; проверено в этом окружении |

## Заблокировано внешними ресурсами (не является PASS)
- **Калибровка осей БАЗИС, real BF-001, save/reopen**: BLOCKED_EXTERNAL — нет Windows GUI-стенда с лицензированным БАЗИС-Мебельщик
- **REQ-003: реальный вызов OpenCode Go**: BLOCKED_EXTERNAL — нет ключа opencode-go; контракт проверен против fake runtime (llm-layer.test.ts)
- **База крепежа .dat + петли**: BLOCKED_EXTERNAL — нет законного файла базы; fastener-путь сохранён из референса и закрыт проверками

SKIP ≠ PASS; PARTIAL — реализовано и проверено на fake host, живая приёмка
остаётся BLOCKED_EXTERNAL до подключения стендов.