# Экспортёр PERO B3D

`pero-b3d-export` получает сцену в JSON через stdin и записывает редактируемую модель BZ85 с профилем БАЗИС-Мебельщик 10.6 (`10.13`). Сборка и экспорт выполняются на Linux и Windows автономно.

```sh
cargo build --release --locked
mkdir -p out
target/release/pero-b3d-export out/cabinet.b3d < fixtures/cabinet.json
cargo test --locked
```

Для сборки нужен Rust 1.95 или новее. CLI принимает существующий каталог с новым путём для файла. На успешном выходе файл уже опубликован целиком. При ошибке CLI возвращает ненулевой код и пишет причину в stderr. Вход ограничен 16 МиБ.

## Входная сцена

Корневые поля `units: "mm"`, `name`, `modules`, `materials` и `panels` обязательны. `groups`, `solids` и общие `bounds` опциональны. Координаты `min` и `max` описывают мировые границы объекта. Вертикаль — Y. Примеры входа находятся в [fixtures](fixtures/).

| Узел | Поля |
| --- | --- |
| `module` | `id`, `name` |
| `material` | `id`, `name`, `color` в `#RRGGBB`. Метаданные `kind`, `thickness`, `unit`, `stockWidth` опциональны. |
| `group` | `id`, `moduleId`, `name`. `parentId`, `properties` и `translation: [x, y, z]` опциональны. Смещение группы отсчитывается от её родителя. |
| `panel` | `id`, `moduleId`, `name`, `materialId`, `plane`, `min`, `max`. Опциональны `groupId`, `role`, `contours`, `edges`, `holes`, `frame`, `bend`. |
| `solid` | `id`, `moduleId`, `name`, `materialId`, `min`, `max`, `frame`, `geometry`. Опциональны `groupId`, `role`, `sku`. |

У обычной панели `plane` задаёт локальные оси и толщину.

| `plane` | `u`, `v` от `min` | Нормаль |
| --- | --- | --- |
| `xy` | X, Y | +Z |
| `xz` | X, Z | +Y |
| `yz` | Y, Z | +X |

- `contours` содержит внешний замкнутый обход и затем замкнутые вырезы. Сегмент принимает форму `{type: "line", start, end}`, `{type: "arc", start, end, center, clockwise}` или `{type: "circle", center, radius}`. `start`, `end` и `center` — пары `[u, v]`. Окружность занимает весь обход. Линии и дуги идут в порядке обхода. Без `contours` строится прямоугольник. Его сегменты идут вдоль нижней, правой, верхней и левой сторон в локальных `[u, v]`.
- `edges` содержит `{segmentIndex, materialId, thickness, width?, contourIndex?}`. Индексы начинаются с нуля. По умолчанию `contourIndex` указывает на внешний обход. Номер сегмента относится к порядку на входе. Экспортёр сохраняет привязку при отражении и нормализации обхода.
- `holes` содержит `{center, diameter, depth, face, name?}`. `face: "min"` задаёт вход со стороны меньшей координаты по нормали, `"max"` — с противоположной. Если глубина равна толщине, выборка сквозная. Круги должны целиком лежать внутри материала и быть разнесены. БАЗИС получает редактируемые круговые выборки TFurnCut, а технологическая присадка THole относится к отдельному формату.
- Для ориентированной панели используется `plane: "xy"` и `frame: {origin, rotation, width, height, thickness}`. `origin` — мировое начало локальной рамки. `rotation` — кватернион `[x, y, z, w]`. Контуры и центры выборок отсчитываются от её локального `[0, 0]`.
- Для вертикального кругового гиба используется `plane: "xy"` и `bend: {center, outerRadius, thickness, startDegrees, arcDegrees}`. `center` — мировая пара `[x, z]`. Отсчёт угла идёт от +X к +Z. Локальная `u` — расстояние вдоль внешней дуги от начала, `v` — высота от `min[1]`. Внешняя поверхность — `face: "min"`, внутренняя — `"max"`. Толщина меньше радиуса. Развёртка соответствует полному углу гиба.
- `solid.frame` содержит `origin` и `rotation` в мировых координатах. `solid.geometry` принимает `{kind: "extrusion", height, contours}` или `{kind: "revolution", height, bottomRadius, topRadius}`. Профиль выдавливания лежит в локальной XY, высота и ось вращения направлены вдоль локальной +Z.

Границы и начала рамок задаются с учётом конечного положения групп. БАЗИС получает относительные преобразования и дерево, пригодное для редактирования. Идентификаторы сцены и RGB сохраняются в пользовательских параметрах CAD. Отображение материала в БАЗИСе использует его локальную базу по имени `Mat`.

## Контрольная тумба

Две редакции собираются из [закрытой сцены](fixtures/reference-tumba.json) и [открытой сцены](fixtures/reference-tumba-open.json). [Адаптер](fixtures/generate-reference-tumba.py) переводит инженерные размеры и соединения из `examples/reference_tumba/spec.json` и `assembly_builder.py` проекта V1, ревизия `425e2110141b746847881241a2f814ca4d24ffc8`. Сцены содержат 42 панели, 38 объёмных тел, 25 вложенных групп и 32 выборки. Крепёж и направляющие представлены геометрическими моделями из инженерного рецепта. Их происхождение хранится в свойствах групп.

```sh
python fixtures/generate-reference-tumba.py --v1 /path/to/bazis_auto --pose closed --output fixtures/reference-tumba.json
python fixtures/generate-reference-tumba.py --v1 /path/to/bazis_auto --pose open --output fixtures/reference-tumba-open.json
```

Протокол фактической проверки файлов находится в [ACCEPTANCE.md](ACCEPTANCE.md).

## Происхождение кода

В `src/upstream` находятся файлы `b3d.rs` и `contour.rs` из Dowel Craft `c92d8829ecf7a750b586e0d82afd6656f04bf6f6`. Запись байтов контура использует представление из `export.rs` той же ревизии. Профиль документов, групп, панелей и обработок версии 10.13 реализован в `src/native.rs` по нативным файлам БАЗИС 10.6. Сохранены [MIT](LICENSE-DOWEL) и [NOTICE](NOTICE-DOWEL.md). [Ревизия Dowel Craft](https://github.com/shoman4eg/dowelcraft/tree/c92d8829ecf7a750b586e0d82afd6656f04bf6f6/crates/dowel/src)
