# База крепежа

`fasteners-boyard.config` — официальный файл параметрического крепежа BOYARD
для Системы БАЗИС, публично распространяется производителем через файловый
архив Базис-Центр: https://bazissoft.ru/file/furniture (модуль Boyard,
модель model_Boyard.zip, внутри `Boyard/Фурнитура/Fasteners_Boyard.config`).

Формат — XML БАЗИС (`<Fasteners><Group><Fastener>`), его же читает
нативный `NewParamFastenerDB().LoadFromFile()` и наш парсер
`packages/catalogs/src/fasteners.ts`.

Сервер отдаёт эту базу агенту командой `fastenerDB` (b64) ДО любых
команд `fastener` — требование префлайта (ТЗ 8.4).
