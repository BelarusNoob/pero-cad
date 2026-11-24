# Веб-приёмка PERO

Тест открывает опубликованный сайт в Chromium и через интерфейс создаёт отдельные проекты с синтетическими эскизами. Для входа используйте выделенное для приёмки приглашение. Код передаётся через `PERO_ACCEPTANCE_INVITE_FILE` или `PERO_ACCEPTANCE_INVITE` и не входит в отчёт.

```sh
npm ci --prefix scripts/acceptance/browser
npm exec --prefix scripts/acceptance/browser -- playwright install --with-deps chromium
node --test scripts/acceptance/acceptance.test.mjs
```

Если Chromium уже установлен, укажите путь в `PERO_ACCEPTANCE_CHROME`. В производственном контейнере браузер не нужен.

```sh
# После установки релиза на целевой площадке
node scripts/web-live-check.mjs --mode mini --base-url "$PERO_BASE_URL" --digest "$IMAGE_DIGEST" --output "$QA_OUTPUT"

# Первичная приёмка и проверка после смены конфигурации провайдера
node scripts/web-live-check.mjs --mode public --base-url "$PERO_BASE_URL" --output "$QA_OUTPUT"
```

`public` проверяет два эскиза шкафа с двумя и тремя фасадами. `mini` проверяет один эскиз. В обоих режимах OpenCode Go GLM‑5.3‑Flash создаёт шкаф шириной 600 мм с одной полкой, затем меняет ширину на 800 мм и добавляет вторую полку. `ci` проверяет путь от браузера до бэкенда с детерминированным тестовым провайдером в закрытой Docker-сети, без внешних вызовов моделей. Пример запуска находится в `scripts/ci/run-web-acceptance.sh`.

Во время расчёта тест ждёт события активности и сверяет итог с квитанцией вызова провайдера. Таймер простоя сбрасывается по каждому новому событию. `--idle-seconds` меняет длительность простоя. Скачанная прежняя редакция должна совпадать с исходным B3D побайтно. В папку результатов входят `acceptance.json`, проверенные файлы и снимки модели. Для повторного запуска используйте новую папку.
