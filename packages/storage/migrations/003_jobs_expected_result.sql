-- Миграция 003: expectedResult — ожидаемый результат apply (количество панелей,
-- geometryHash) хранится В КОЛОНКЕ, а не в v5 payload (конверт v5 строгий,
-- поле expectedResult появляется только в v6).

ALTER TABLE jobs ADD COLUMN expected_result jsonb;
