# PERO CAD. Интерфейс A «Диалог»: архитектура и план работ

**2 января 2027 года.** Владелец утвердил компоновку A «Диалог» решением №47. Этот файл — подробный план перехода студии на утверждённый интерфейс: контекст, архитектура фронтенда, порядок задач и проверки. Статусы и фактические результаты задач ведутся в таблице [IMPROVEMENTS_PLAN.md](IMPROVEMENTS_PLAN.md) (строки №362–№387), требуемая поддержка сервера — в [docs/ui-dialog-server-requirements.md](docs/ui-dialog-server-requirements.md).

## Комплект задания

Комплект хранится вне репозитория и в него не копируется (решение владельца):
`E:/PERO-CAD-Knowledge/restart-2026-12-29/ui-approved-A/` — `README.md` (задание),
`DESIGN.md` (токены, размеры, поведение), `FLOW.md` (экраны и переходы),
`CONTRACTS.md` (границы интерфейса и сервера), `ACCEPTANCE.md` (проверки),
`index.html` (карта 40 экранов) и `screens/`. Архив `PERO-CAD-UI-A-47.zip` по составу,
размерам и CRC-32 всех 46 файлов совпадает с этой папкой (сверено в №362).

Для работы сверяться с экранами: «Создание» (kitchen, selected, palette, two, branch, dates,
tree, night), «Новый диалог» (login, new, questions, building, ready), «Осмотр» (viewer, moves,
door, xray, guest, comment), «Подготовка B3D» (review, fixing, pause, blocked, issue, inspect,
verified), «Кабинет» (costs, team, users, models, knowledge), «Телефон» (m-chat, m-part,
m-request, m-choice, m-result, m-history, m-review, m-stop, m-motion).

Тексты тестовой переписки, предзаданные операции, часы, суммы, подписи о макете, ответы по
таймеру и сами снимки в продукт не переносятся.

## Контекст

**База.** `origin/staging` = `origin/main` = `main` = `0724f9ad` — коммит, по которому
`CONTRACTS.md` сверяет API («Что есть в выпуске №361»). Перед каждой задачей — `git fetch` и
ветка от свежего `origin/staging`.

**Выпуск №361.** Фронтенд лежит в `studio/src` внутри пакета `@pero/studio`, где рядом —
`server`, `agent`, `kernel`, `library`, `provider`, `usage`. Рабочее место «чат слева / 3D
справа» с общей верхней панелью 62 px и тремя вкладками; состояние изделия — набор `useState`
в `Work` (`Studio.tsx`): каждая порция опроса журнала (650 мс) перерисовывает всё рабочее
место и вызывает `ArtifactView.update()` → отрисовку WebGL без визуальных изменений. Камера
перспективная (`PerspectiveCamera(20°)`), ТЗ требует ортографическую.

- Сервер поддерживает: журнал по `seq`, сообщения (текст / изображения / пометки / ответы +
  контекст редакции, задания, экрана), `now|queue`, остановку, версии с `parentId`, сравнение,
  миниатюры, сцену и контрольные точки, монтаж, просмотр B3D/SKP ≤ 250 МиБ, командные расходы
  (администратору), владельца изделия и права.
- Сервер не поддерживает: личные аккаунты для студии (только код приглашения), проекты, паузу
  по запросу, независимое ревью и допуск к выдаче, клиентские ссылки и комментарии, личные
  расходы, администрирование сотрудников / моделей ИИ / знаний, явную связь фасада ящика с
  коробом, подтверждённые источником зависимости движения и событие завершения движения
  (сама последовательность доступов `requiresOpen` на сервере есть), делегирование вопроса.
  Подробно — в файле требований к серверу.

**Решения владельца по объёму.** Фронтенд — в `apps/frontend`. Только интерфейс: где сервер
уже поддерживает — интегрировать сразу; где нет — сделать интерфейс с явным состоянием
недоступности и описать нужную поддержку в отдельном файле. Выдачу B3D визуально переделать,
недостающую серверную функцию не делать, а описать. Компонентная архитектура с
переиспользованием элементов и без лишних перерисовок.

## Принципы

1. Меняем только приложение «Диалог» в `apps/frontend`: `src/app/*`, общие `style.css`,
   `controls.tsx`, `scene/ArtifactView.tsx` и его помощники, а также существующие модули
   `src/live/*` — они переносятся в `src/app` или удаляются по мере задач. Автономный прототип
   (`App/Desk/Brief/ProofViewer`, `portable.mjs`, `pero-studio.html`) переносится в №363 как
   есть и дальше не трогается.
2. Никаких новых полей, маршрутов, миграций и правок `studio/server` / `apps/api` (кроме пути
   сборки в `config.ts`); каждый вызов — из списка «Что есть в выпуске №361».
3. Без новых зависимостей и библиотеки роутинга: `React.memo`, `useSyncExternalStore`,
   `useCallback`/`useMemo`, CSS container queries уже есть в стеке.
4. Для функций без сервера адаптер возвращает `unsupported` с причиной → экран показывает
   понятное состояние. Без демо-данных, таймеров, тестовых ролей, фиктивного успеха.
5. Адреса `?item=&revision=&assembly=` сохраняются (`studio-entry.ts`, ссылки из CSV расходов,
   `web-studio-static.test.ts`); страницы — через hash чистыми функциями `route.ts`.
6. Логика — в чистых модулях (тестируются напрямую); компоненты — через
   `renderToStaticMarkup`, как в существующих `tests/unit/studio-*.test.ts` (DOM-среды в
   проекте нет). Тесты со старыми подписями («Редакция N», главная с двумя карточками)
   переписываем под утверждённые тексты («Версия N»), сохраняя поведенческие проверки
   (идемпотентность, единственная ссылка на файл, отсутствие фиктивных состояний).
7. Управление доступом коллег (`Sharing.tsx`, роли `viewer|editor`) скрываем (решение №46);
   серверный маршрут не трогаем.
8. Повторно используем: `conversation()` (`ChatThread.ts`), `prepareSend`/`mergeUpdates`
   (`state.ts`), `recoveryFor` (`recovery.ts`), `assembly*` (`assembly.ts`), `OrbitMemory`
   (`artifact-inspect.ts`), `Changes`, `RunnerMeasurements` и родственные отчёты.

## Архитектура фронтенда

### Каталоги и слои

```
apps/frontend/                  фронтенд «Диалог» — пакет @pero/frontend, сборка apps/frontend/dist
  index.html  package.json  tsconfig.json  portable.mjs  view-pack.mjs
  src/
    main.tsx                    точка входа: приложение или прототип по <meta name="pero-live">
    style.css                   токены и глобальные стили; controls.tsx — Tool, useDismiss
    scene/                      three.js: ArtifactView, artifact-*, dimensions, screen-capture, xray-light, ortho.ts
    live/                       логика без UI: types, state, recovery, assembly, ChatThread, ChatText…
    App.tsx, Desk.tsx, Brief.tsx, ProofViewer.tsx…   автономный прототип (не трогаем)
    app/                        приложение «Диалог»
      Studio.tsx                корень: сессия → Shell → маршрут
      ui/     Button Field Surface Menu Tabs Status Notice Swatch Avatar List Page Kbd Split
      data/   client store journal capabilities + адаптеры items/expenses/shares/accounts/…
      shell/  Nav Shell Session SignIn route.ts
      work/   Work Start ChatPane Thread Message ActionsSummary Questions VersionCard Mention
              Composer ScenePane SceneFrame SelectionCard Toolbar Opening History ItemInfo
              Findings WorkState Viewer
      pages/  Items Profile ExpensesTeam ExpensesOwn Users Models Knowledge Guest
tests/unit/studio-*.test.ts     импортируют ../../apps/frontend/src/...
```

CSS — по компоненту (`Component.css` рядом), классы с префиксом (как существующие `lc-*`,
`live-*`), общие токены в `style.css`.

### Поток данных и правило перерисовок

1. **Состояние — вне React.** Журнал, опрос, очередь, выбранная версия и сессия живут в store
   (`useSyncExternalStore`); компоненты подписываются селекторами ровно на те срезы, которые
   показывают. Опрос без изменений не перерисовывает ничего; уход на другую страницу и возврат
   сохраняют состояние изделия.
2. **Тяжёлые компоненты — `memo` с явными компараторами** (экспортируемые чистые функции под
   тестами): `ArtifactView`, `SceneFrame`, `Toolbar`, `SelectionCard`, `Thread`, `Composer`,
   `Questions`, `VersionCard`, строки списков. Нерелевантное изменение пропса → перерисовки
   нет.
3. **Стабильные колбэки** — действия store и `useCallback` с рефом на свежее состояние;
   родительская перерисовка не «протекает» вниз. В пропсах memo-компонентов нет встроенных
   объектов, массивов и функций — константы модуля или `useMemo`.
4. **Сцена обновляется только по изменению вида.** `ArtifactView.update()` вызывается, когда
   изменились `xray, grid, dimensions, dark, selected, hidden/transparent, opened/inspection,
   camera.seq, artifact`; множества сравниваются по содержимому; `schedule()` — только при
   реальном изменении. Простой опрос не приводит к отрисовке WebGL.
5. **Списки** — ключи по устойчивым идентификаторам (`seq`, `jobId`, `revision.id`,
   `part.sourceId`), строки — memo.
6. **Контекст — только для стабильных значений** (сессия, тема, маршрут). Тема — класс на
   корне и CSS-переменные: переключение не монтирует заново сцену и ленту.
7. **Стили вместо JS для размеров**: container queries и `:has()`; `matchMedia` в React —
   только для смены структуры (≤780, ≤1110).

### Переиспользование элементов

| Элемент | Где используется |
|---|---|
| `Page`, `Field.Search`, `List.Row`, `Status`, `Notice` | Мои изделия, Расходы (свои / команды), Сотрудники, Модели ИИ, База знаний, Профиль |
| `Button` (Tool), `Menu`, `Swatch`, `Status`, `Kbd` | Чат (вопросы, карточки версий), сцена (инструменты, карточка детали, «Открывание», сведения), просмотр файла, гостевой вид |
| `Surface` (окно / панель) | История версий, комментарии клиента, подтверждение остановки, выбор проекта, фильтры |
| `Split`, `Tabs` | Рабочее место (чат / сцена), телефонный режим |
| `Status`, `Notice` | Состояния «Недоступно до сервера» на всех экранах |

## Задачи

Каждая задача — ветка `feature/N` от свежего `origin/staging`, по очереди; после каждой staging
остаётся рабочим. Статус и результат — в [IMPROVEMENTS_PLAN.md](IMPROVEMENTS_PLAN.md).

| № | Задача | Ключевые файлы | Проверка RED→GREEN |
|---|---|---|---|
| 362 | Сохранить план, внести задачи в IMPROVEMENTS_PLAN.md, описать требования к серверу | `UI_DIALOG_PLAN.md`, `IMPROVEMENTS_PLAN.md`, `docs/ui-dialog-server-requirements.md` | документация; CRC архива; номера сверены |
| 363 | Перенести фронтенд в `apps/frontend` (`@pero/frontend`) | `git mv studio/src apps/frontend/src`, `index.html`, `tsconfig.json`, `package.json` (frontend-зависимости; в `studio/` остаются серверные), `portable.mjs`, `view-pack.mjs`, `studio/README.md` → `apps/frontend/README.md`; `apps/api/src/web/config.ts` (staticRoot), `infra/Dockerfile.web`, `.dockerignore`, `infra/Dockerfile.web.dockerignore`, корневой `package.json` (скрипты `frontend:dev/build`, lock без обновления версий), `.github/workflows/checks.yml`, `scripts/ci/test_no_python.mjs`, импорты `../web/src/…` в `scene/`, 36 unit-тестов, `studio/server/README.md` | новый `studio-frontend-location.test.ts` (путь staticRoot, нет ссылок на `studio/src`, `studio/dist`) → RED; после переноса: полный unit, integration (`studio-site`, `studio-api`), сборка, `node --test scripts/ci`, образ `infra/Dockerfile.web`, локальный запуск |
| 364 | Ввести токены визуальной системы DESIGN.md | `style.css`: `--bg --paper --side --soft --ink --muted --line --accent --ac-good --ac-bad`, свет/тьма, 14/1.45, Segoe UI + Georgia, тени, фокус 2/3, reduced-motion; старые имена — псевдонимы | `studio-tokens.test.ts` |
| 365 | Выделить переиспользуемый набор элементов | `app/ui/*`; `controls.tsx` (Tool, useDismiss → фокус и возврат); внедрить в список изделий и расходы | SSR элементов, `studio-ui.test.ts` |
| 366 | Вынести данные из компонентов | `app/data/{client,store,journal,capabilities}.ts`; опрос и производные состояния вне React; `Work` подписывается селекторами | `studio-journal`, `studio-client`, `studio-store` тесты |
| 367 | Собрать каркас: навигация 44 px, маршруты, страницы, вход | `app/shell/*`, `app/shell/route.ts`, `SignIn.tsx` (почта + пароль через существующий `POST /api/web/session`; код приглашения — пока студия не принимает аккаунтные сессии), `Studio.tsx` (убрать `header.top`) | `studio-route.test.ts`, SSR каркаса, `studio-signin.test.ts` |
| 368 | Открыть чистый старт «Что спроектируем?» | `app/work/Start.tsx` (замена `Home.tsx`, `home.css`, `HomeIllustrations.tsx`): блок ≤750, заголовок `clamp(29px,3vw,39px)`, поле 17/69, проект — недоступен, имя модели; до отправки нет изделия и сцены (И1) | `studio-start.test.ts` |
| 369 | Настроить разделитель чата и сцены | `ui/Split.tsx`, `work/Work.tsx`: 33,5 %, 27–54 %, 353–950, ±2 п. п., «Ширина чата», скрытие чата, разделение при первой геометрии | `studio-split.test.ts` |
| 370 | Ортографическая камера; сцена обновляется только по изменению вида | `scene/ortho.ts`, `ArtifactView.tsx` (memo + компаратор), `artifact-inspect.ts`: `OrthographicCamera`, вид по габаритам и ходу, «Спереди» сохраняет сдвиг/масштаб, «Исходный ракурс», шаг 1,18 | `studio-ortho.test.ts`, `studio-scene-equal.test.ts` |
| 371 | Инструменты внизу по центру и «Открывание» | `work/Toolbar.tsx`, `work/Opening.tsx`: рентген, сетка, масштаб, «Спереди», исходный ракурс, сведения; группы по `motions`, поворот/выдвижение, прямое действие, явное «нет подтверждённой привязки» | SSR, `studio-motion-ui*.test.ts` |
| 372 | Шапка сцены и карточка детали | `work/SceneFrame.tsx`, `work/SelectionCard.tsx`: история по дате, клиентская ссылка (недоступна), действие этапа, «Скачать B3D» в утверждённом виде с серверной проверкой; габариты Ш×Г×В, статус, ограничения; «Открыть/Закрыть», «В сообщение», снятие; смещение 66→128 при ≤620 | `studio-one-model-ui`, `studio-panel-bounds-ui` |
| 373 | «Сведения об изделии» | `work/ItemInfo.tsx`: ≤380, поиск и фильтр, состав, материалы, фурнитура, присадка, источники, проверки; одноимённые фасады различаются шкафом и положением | SSR списка и поиска |
| 374 | Ход работы, уточнение, остановка, ошибки | `work/WorkState.tsx` поверх store: этапы `shape/runners/joints/hardware`, первая геометрия → сцена и уведомление, «сейчас / в очередь», остановка с подтверждением, разбор 400…503, восстановление без автотрата; пауза по запросу — недоступна | `studio-live-state`, `studio-recovery-ui`, `studio-chat-thread` |
| 375 | Замечания, «Осмотреть узел», состояния допуска | `work/Findings.tsx`: `geometryReview` (`coverage`, `findings`) — проблемы и неполное покрытие раздельно, подсветка без сдвига камеры, «Не хватает данных»; ревью, «Подготовить к производству», «Проверено» — недоступны до сервера | SSR |
| 376 | Лента сообщений | `work/{Thread,Message,ActionsSummary}.tsx` (из `Chat.tsx`), memo-строки по `seq`: свои справа (r11, ≤86 %/565), ответ Georgia 18/1,48, лента ≤774, компактные действия, позиция чтения + «к последнему» | `studio-thread.test.ts` |
| 377 | Вопросы агента | `work/Questions.tsx`: счётчик, строки ≥47, иллюстрация, свой ответ, комментарий, «Доверить агенту» (текстом в `answer`), назад/далее, цифровые клавиши вне полей (И2) | SSR + логика ответов |
| 378 | Карточки версий и история по дате | `work/{VersionCard,History}.tsx`: карточка ≥68, миниатюра 57 с наклоном −7°, «Открыть»; меню 248 px ≤65 %/600; ветвление, синхронная смена (И6) | `studio-assembly-view.test.ts` |
| 379 | Упоминания деталей и метки | `work/Mention.tsx`, `ChatText.tsx`, `SelectionCard.tsx`: пунктир, подсветка при наведении/фокусе, закрепление, несколько меток, «В сообщение» добавляет к ранее добавленным (И5) | `studio-mention.test.ts` |
| 380 | Поле ввода | `work/Composer.tsx`: изолированное состояние, радиус 20, минимум 38, метки над текстом, вложения, имя модели, сейчас / в очередь / остановить, кнопка 31×31 `#c26341` | SSR |
| 381 | «Просмотр» файла | `work/Viewer.tsx`: выбор или перетаскивание B3D/SKP, чтение / ошибка / отмена / повтор, ограничения импорта, без WebGL 2 — объяснение (И9) | `studio-viewer.test.ts` |
| 382 | Телефонный режим ≤780 | `shell/Shell.tsx`, `work/ChatPane.tsx`: один экран, «Чат»/«Модель», уведомление о модели, меню ≤290/86 %, панель модели на 61 выше нижней границы, действие ниже на 12 (И4) | SSR, container queries |
| 383 | Доступность и клавиатура | `ui/*`, все панели: Escape, подписи пиктограмм, снижение анимации, длинные названия, статусы без цвета, 780/781 (И10) | `studio-a11y.test.ts` |
| 384 | «Мои изделия», скрыть доступ коллег, проекты | `pages/Items.tsx`: свои изделия с поиском и историей; удалить `Sharing.tsx`; «Проекты» — состояние «сервер не хранит принадлежность» | `studio-items.test.ts` |
| 385 | «Кабинет» | `pages/{Profile,ExpensesTeam,ExpensesOwn,Users,Models,Knowledge}.tsx`, `data/{expenses,accounts,models,knowledge}.ts`: командные расходы — на `studio-api/expenses`, остальное — состояния недоступности | `studio-expenses.test.ts`, SSR |
| 386 | Гостевой вид и комментарии | `pages/Guest.tsx`, `data/shares.ts`: полноэкранная сцена, комментарии к версии/детали, перенос замечания в черновик; без ссылок — «Ссылка недоступна» (П3) | `studio-guest.test.ts` |
| 387 | Приёмка в браузере, проверка дисциплины перерисовок, документация | `scripts/acceptance/browser/studio-live.mjs`, `README.md`, `apps/frontend/README.md`, `studio/server/README.md`, `docs/capabilities.md`, столбец «Результат» | отчёт по ACCEPTANCE.md |

## Файл требований к серверу

[docs/ui-dialog-server-requirements.md](docs/ui-dialog-server-requirements.md) создаётся в №362 и
пополняется по мере задач. Таблица «экран/снимок → что делает интерфейс → какая поддержка
нужна → пункты плана» со ссылками на код выпуска №361: личная сессия и смена пароля (367);
проекты и принадлежность изделий, закрытие выдачи прав коллег (368, 384); делегирование и
иллюстрации вопросов (377); пауза и продолжение (374); ревью, «Подготовить к производству»,
допуск по точной сборке (372, 375); клиентские ссылки, комментарии, согласование (372, 386);
личные расходы, сотрудники, модели ИИ по ролям, база знаний (385); зависимые ящики (371).

## Порядок работы

- Правила — [AGENTS.md](AGENTS.md) и раздел «Правила работы» [IMPROVEMENTS_PLAN.md](IMPROVEMENTS_PLAN.md). `git fetch`; для каждой задачи `git checkout -b feature/N origin/staging`, номер сверять с таблицей плана и `git branch -a`. Работа в основном checkout (ветка `main`); при параллельной работе — отдельный worktree в `tmp/`.
- Локальная ветка `staging` в этом checkout устарела: отмечена в worktree `tmp/pivot-staging` на `c97a552e` (два локальных коммита эпохи №210, которых нет на `origin/staging`, который ушёл вперёд на 464 коммита). Fast-forward невозможен, reset запрещён правилами, поэтому эту ветку не трогаем. Слияние в staging выполняется от свежего `origin/staging` во временном worktree (`git worktree add --detach tmp/staging-ui origin/staging`), обычным `git merge --no-ff feature/N` и отправкой `git push origin HEAD:staging`; после проверки worktree удаляется. История не переписывается.
- В ветке: тесты → содержательный RED → реализация → GREEN → рефакторинг. Коммиты локальные, короткие русские императивы с « №N». `.zcode/` и чужие файлы не включать.
- Локальные проверки → независимое ревью → обычный merge в `staging` (без squash и cherry-pick) → push → CI зелёный → приёмка на точной ревизии staging → «Результат» заполняется фактически. Перенос в `main` — только по прямому указанию владельца.
- Перенос кода в новые каталоги внутри `src/app` — только вместе с задачей, которая меняет этот компонент; после каждой задачи старые места либо переведены, либо не тронуты.

## Проверка

- В каждой задаче: `npm run test -- tests/unit/<новые и затронутые studio-*.test.ts>` → полный `npm run test`; `npm run frontend:build` (до №363 — `npm run studio:build`); `npm run typecheck`, `npm run web:typecheck`. `npm run test:integration` — в №363 и если затронуты маршруты или сервер (далее не планируется; `studio-site`, `studio-api` остаются зелёными). Падения, повторяющиеся на нетронутом `origin/staging`, атрибутировать, а не чинить в чужой задаче.
- Дисциплина перерисовок: unit-тесты компараторов и селекторов («изменилось нерелевантное → равно»); в №387 браузерный сценарий считает вызовы отрисовки WebGL (`drawElements` через `addInitScript`) за 5 с простоя с открытым изделием — ожидается 0; профиль React DevTools на 1366×850 и 390×844.
- Браузер (сборка не заменяет визуальную приёмку): локальный стенд живой студии (`localStudio`, `studio/server/README.md`) и/или `npm run web:start` с `PERO_STUDIO_ENABLED=1`; окна 1366×850, 1920×919, 390×844, граница 780/781; светлая и тёмная темы; скриншоты вне репозитория. Сценарий №387 — Playwright по `scripts/acceptance/README.md` (приглашение через `PERO_ACCEPTANCE_INVITE_FILE`).
- Отчёт по `ACCEPTANCE.md`: И1–И10 — что проверено; Я1–Я7 (ящики) и П1–П9 (права, выдача, ревью) — раздельно по интерфейсу, серверу и инженерной проверке; недоступное — BLOCKED_EXTERNAL / открыто, «Проверено» не подменяется.

## Чего в плане нет

Серверная разработка (accounts, проекты, пауза, ревью и допуск, клиентские ссылки, личные
расходы, администрирование, контракт зависимых ящиков) — только описание требований. Прототип
`pero-studio.html` и старый сайт `apps/web` не меняются. Переписывание ядра конструктора,
импортёра и расчёта кинематики в задачу интерфейса не входит.
