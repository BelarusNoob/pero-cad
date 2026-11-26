# Проверка сохранённой геометрии по исходным меткам

Нужны локальные `scene.json`, `preview.glb`, `model.b3d`, исходное изображение и заранее размеченный файл проверки. Для комода также укажите карточку размеров, которая предшествовала построению.

```text
node --import tsx scripts/acceptance/visible-feature-proof.mjs <revisionDir> <fixture.json> <originalImage> [accepted-card.json]
```

Утилита читает файлы автономно и записывает `visible-feature-proof.json` рядом со скачанными артефактами. При несовпадении она завершится с кодом 1. В отчёте есть SHA-256 исходника, B3D и GLB, область наблюдения и физически замеренные признаки. Порог границы составляет 1%, порог IoU — 95%.

Вызов из другого скрипта не записывает файлы.

```js
import { readVisibleFeatureFixture, verifyVisibleFeatureProof } from './visible-feature-proof.mjs';

const fixture = await readVisibleFeatureFixture(fixturePath);
const result = await verifyVisibleFeatureProof({ scene, glb, native, source, fixture, accepted });
```

`scene` — объект сцены. `glb`, `native` и `source` — `Buffer` исходных байтов. Для `rounded-drawers` поле `accepted` содержит `width`, `height`, `depth` в миллиметрах или принятую карточку со значениями `groups[].dimensions` в группе `product`. Если стойка перемещена по заданию, укажите зафиксированную независимо точку `originMm`.

Схема `visibleFeatureFixtureSchema` требует `version: 1`, `kind`, `sourceSha256` и описание области `scope`.

| `kind` | Независимые данные |
| --- | --- |
| `projection` | Зафиксированная камера, силуэт, отдельные контрольные точки и разрешение |
| `partition` | Отметки реек, осей и LED, число элементов и цветовая температура |
| `seated-cabinet` | Передняя проекция, поперечные границы кармана и сиденья, центры крючков и число механизмов |
| `rounded-drawers` | Видимые границы, полосы проёмов и независимо принятые размеры. Из файлов считываются дуги и сечения захватов, затем проверяется проход диаметром 18 мм в обеих позах |

Размечайте только видимые границы. Хеш изображения и геометрические ориентиры фиксируются до расчёта. Частные изображения и карточки поставляются отдельно от приложения.
