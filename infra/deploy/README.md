# PERO CAD на сервере

Для «Диалога» используйте [инструкцию запуска студии](../../studio/server/README.md). На рабочем сайте необходимы также закрытая библиотека, изолированный вычислитель и отдельный исполнитель.

## Автообновление действующей студии на CT115

Переход из staging в main по-прежнему выполняется по решению владельца. После успешного CI main публикует манифест stable в GHCR. Служба проверяет его примерно каждые две минуты. При неизменном манифесте контейнеры не заменяются.

Для перехода с прежней службы используйте отдельную копию `infra/deploy` на CT115. Сохраните текущие unit-файлы, состояние и каталог deploy. До установки убедитесь, что таймер выключен, служба завершена и нет незавершённой транзакции. `install-studio-watcher.sh` устанавливает Node, модули и переопределение команды systemd. Действующие Compose с исполнителем и ВМ, секреты и образы остаются на месте. Общий установщик старого сайта на этом хосте применять нельзя.

Выполните от root, задав `REV` как полный SHA уже проверенной и работающей ревизии main. Перед включением таймера убедитесь в результате `already accepted` и неизменности ID контейнеров.

```sh
bash ./install-studio-watcher.sh
cd /opt/pero-cad
node_runtime=runtime/node-v22.23.5/bin/node
"$node_runtime" deploy/watch-studio.mjs --adopt "$REV"
"$node_runtime" deploy/watch-studio.mjs
systemctl enable --now pero-cad-watch.timer
```

Команда `--adopt` сверяет stable, текущие привязки, фактические образы, службы и публичный экран. Затем она сохраняет старое состояние в `state/watch.json.before-studio-*`. Для просмотра состояния используйте `"$node_runtime" deploy/watch.mjs --status`.

Новый выпуск ожидает свободного окна для запросов сайта, импорта и очереди студии. После блокировки принятия заданий сохраняются дамп PostgreSQL, весь том изделий, обе конфигурации Compose и привязки образов. В `state/studio-backups` хранятся две последние проверенные копии, `current` и `previous`. Проверяются список дампа, читаемость архива и контрольные суммы. Сбой резерва открывает приём запросов с прежними образами.

После установки сверяются версия и образы web и studio-worker, здоровье служб, внутренний healthz и публичная форма входа. Оплачиваемые обращения к ИИ не выполняются. При неудаче обработчик возвращает предыдущие образы и проверяет их до возобновления приёма заданий. Прерванную транзакцию подхватывает следующий запуск. Если откат не подтверждён, шлюз остаётся закрытым. Проверьте `journalctl -u pero-cad-watch.service` и состояние служб. После устранения причины повторите проверку отклонённого выпуска с `--force-retry`. Откат образов требует совместимой схемы БД, восстановление данных из архива вручную согласуется отдельно.

## Прежние службы и клиентские ссылки

На CT115 работают PostgreSQL, backend с Rust-экспортёром и внутренний OpenCode. Публичный Caddy обслуживает `https://cad.peromebel.by` и передаёт запросы через WireGuard. Новые приглашения сопоставляются со старыми идентификаторами владельцев.

Backend обращается к GLM-5.3-Flash напрямую через OpenCode Go. Все запросы к GLM используют `reasoning_effort=max`, включая повторное чтение фотографии и восстановление прерванного ответа. GLM распознаёт видимые детали. Backend рассчитывает геометрию, проверяет файлы и применяет однозначные числовые правки локально.

Бесплатные модели сотрудник выбирает вручную. Для них служит официальный `@opencode/cli` V2. Каталог загружается из `/api/model?types=chat`, и генерация идёт через штатную сессию OpenCode с выбранным идентификатором модели. Внутренний сервер принимает Basic-аутентификацию с именем `opencode`. При обновлении `bootstrap-secrets.mjs` переносит существующий внутренний пароль в конфигурацию V2. Ключ Go остаётся в backend. [Переход OpenCode на V2](https://opencode.ai/docs/migrate-v1/)

## Первичное подключение

Контейнер использует Ubuntu 24.04, 4 ядра, 6 ГиБ памяти и 40 ГиБ на `local-zfs`. На Proxmox включены `nesting` и `keyctl` для непривилегированного LXC. Сервисный адрес — `10.203.0.115/24` на `vmbr1`, шлюз — `10.203.0.1`. На VPS маршрут `10.203.0.115/32` включён в AllowedIPs существующего WireGuard-пира. Сетевые правила PVE разрешают Caddy с `10.200.200.1` подключаться к порту 8787 этого контейнера и обеспечивают исходящие DNS и HTTP(S) для самого CT.

На VPS основной Caddyfile подключает `import /etc/caddy/pero-cad/site.caddy`. Содержимое этого файла хранится в [edge.Caddyfile](edge.Caddyfile). При первоначальной приёмке импортируемый `acceptance-gate.caddy` требует заголовок `X-Pero-Release-Probe` с одноразово созданным значением. Его копия для приёмочного клиента хранится в `/opt/pero-cad/secrets/probe` с режимом 0600. После успешной проверки конфигурация этого шлюза заменяется комментарием и проходит `caddy validate` перед reload. Сайт отделяет приглашения сотрудников от приёмочной учётной записи. При восстановлении VPS восстановить также этот import, оба файла vhost, маршрут WireGuard и файлы ретранслятора OpenAI из раздела [«Ретранслятор OpenAI»](#ретранслятор-openai).

## Выпуск

1. CI собирает и проверяет образ. После проверок ветки `main` GitHub публикует `ghcr.io/belarusnoob/pero-cad-release:stable`. Манифест связывает Git SHA и два неизменяемых digest.
2. При первой установке на CT115 создать учётные данные из каталога выпуска. Для этой команды нужен запущенный Docker.

   ```sh
   node_runtime="$(bash install-node-runtime.sh /opt/pero-cad)"
   "$node_runtime" ./bootstrap-secrets.mjs
   ```

   Установить ключ OpenCode в `/opt/pero-cad/secrets/go.env` и авторизовать root Docker в GHCR с правом `read:packages`. Затем выполнить `bash install-watcher.sh`. При первичном переносе восстановить данные до запуска backend.
3. Выполнить `systemctl start pero-cad-watch.service`. Первый выпуск проходит полный браузерный сценарий. Последующие выпуски проходят генерацию и правку с реальной GLM. Для первоначальной проверки за внешней служебной страницей приёмочный запрос использует секрет из `/opt/pero-cad/secrets/probe`.
4. Проверить `/opt/pero-cad/runtime/node-v22.23.5/bin/node /opt/pero-cad/deploy/watch.mjs --status` и отчёт в `/opt/pero-cad/state/acceptance/`. После первого успешного результата открыть публичную форму входа в Caddy и включить `systemctl enable --now pero-cad-watch.timer`.

Оба инсталлятора копируют Node.js 22.23.5 из закреплённого Docker-образа в `runtime/node-v22.23.5/bin/node` своего каталога `/opt`. Они проверяют бинарник перед атомарной установкой и повторно используют проверенную копию. Инициализация секретов и команда разрешения повтора используют её абсолютный путь.

Приёмка проверяет интерактивное 3D-превью и отдельное открытие ящиков в предусмотренных сценариях. Для эталонных проектов также проверяются исходные вложения, скачанные B3D и GLB и подписанные проекции там, где они заданы. Студийный PNG исключён из критериев выпуска. Watcher принимает новые отчёты без поля `png` и исторические отчёты с этим полем.

Watcher берёт блокировку, закрывает приём новых рабочих ходов и дожидается завершения текущих. Состояние принятого и предыдущего выпусков хранится в закрытом каталоге `state`. В случае сбоя оператор видит этап и результат попытки. После устранения причины запустить `/opt/pero-cad/runtime/node-v22.23.5/bin/node /opt/pero-cad/deploy/watch.mjs --force-retry`. Параметр `--full` повторяет полный сценарий публичного сайта.

Перед входом на сайт скрипт приёмки проверяет браузерные ESM-модули и исходники активного корпуса без доступа к сети, затем загружает геометрический верификатор в проверяемом web-образе. В следующей команде `web_digest` — полный дайджест локально загруженного образа. Выполните её в root-сессии CT.

```sh
root=/opt/pero-cad
output="$root/state/acceptance/$(openssl rand -hex 6)-$(openssl rand -hex 5)"
install -d -m 700 "$output"
bash "$root/deploy/accept-release.sh" "$root" "ghcr.io/belarusnoob/pero-cad-web@$web_digest" public "$output" --prepare-only
cat "$output/browser-preflight.log"
```

Проверка читает смонтированный `state/reference-suite` и завершается до чтения приглашения и запуска браузера. При первом запуске для нового browser lock может понадобиться загрузка закреплённых npm-пакетов и образа Playwright. Подготовка не запускает backend или GLM.

Watcher хранит в `state/watch.json` дайджесты трёх последних успешно принятых выпусков. При установке список заполняется из уже подтверждённых `accepted` и `previous`. Успешная повторная проверка сохраняет прежние записи. Перед чтением `stable` watcher убирает экспортный снимок и возвращает его после завершения проверки или отката. Сайт отдаёт только версию и SHA-256 отпечатки снимка по `/api/web/release-retention.json`. Очистка GHCR использует его в течение 15 минут, сохраняет принятую пару образов и пропускает удаление, если снимок временно недоступен или один из выпусков отсутствует в реестре. Во время обновления watcher и API размер реестра может временно вырасти. Для CT достаточно прежнего доступа `read:packages`.

Для приёмки с отчётом схемы 3 установите watcher из того же среза, что и проверяемый образ. Watcher пересчитывает ожидание GLM по сетевым интервалам квитанций `max`. Общее время и скорость приложения видны отдельно. Предел в 5 секунд для локальной числовой правки сохраняется. Подтверждённое ожидание GLM может превышать 120 секунд. Таймер отсутствия активности остаётся в браузерном сценарии.

## Данные и доступ

Ежедневный архив формата 2 создаёт `cad-backup.mjs`. В нём полный дамп PostgreSQL, файлы моделей из того же снимка и каталог текстур. Рабочие архивы хранятся в `/var/backups/pero-cad`, архивы CT116 — в `/opt/pero-cad-staging/state/backups`. Для чтения, проверки и восстановления архивов формата 1 используется `migration_web.mjs`. Оба формата содержат закрытые данные и хранятся в стороне от публичных отчётов CI.

### Закрытое хранилище объектов CAD

Compose задаёт `BAZIS_CAD_OBJECT_ROOT=/var/lib/pero-cad/objects` и подключает туда именованный том `cadobjects` к сервису `web`. В этом томе новые импорты B3D и SKP сохраняют исходник, сцену и GLB. Для ранее импортированных редакций backend продолжает читать данные из PostgreSQL. У тома отдельное имя на каждом развёртывании. На CT115 это `pero-cad_cadobjects`, на CT116 — `pero-cad-staging_cadobjects`. В контейнере каталог принадлежит пользователю `node` (UID и GID 1000) и имеет режим `0700`. Файлы выдаются через маршруты с проверкой доступа.

Перед запуском выпуска обновите `compose.yaml` из той же ревизии через `install-watcher.sh` или `install-staging.sh` для нужного стенда. Compose создаст том при первом запуске. При пересоздании `web` сохраните прежнее имя Compose-проекта и том.

Для переноса старых импортов сначала проверьте полный архив. Команда `migrate` переносит один пакет и возвращает остаток. Повторяйте её, пока `remainingSources` и `remainingRevisions` не станут равны нулю. Между запусками обработанные редакции остаются доступны. На CT116 выполните от root с текущим файлом выпуска.

```sh
cd /opt/pero-cad-staging
node_runtime=runtime/node-v22.23.5/bin/node
cad_backup=migration-tools/cad-backup.mjs
"$node_runtime" "$cad_backup" --staging backup
# Укажите полный путь к архиву из результата команды backup.
"$node_runtime" "$cad_backup" --staging verify "$archive"
docker compose --project-name pero-cad-staging --env-file state/release.env \
  -f db.compose.yaml -f compose.yaml -f staging.compose.yaml exec -T web \
  node --import tsx apps/api/src/web/cad-object-migration-cli.ts migrate
```

`verify` проверяет SHA-256 архива и восстанавливает его во временную БД и каталоги. Список объектов восстановленной БД должен в точности совпасть с манифестом. Для проверки существующей редакции `verify-migrated-project.mjs` скачивает B3D от имени владельца и сравнивает SHA-256 с эталоном. Для архива со ссылками на том нужен образ начиная с №46. Откат на более ранний образ использует архив до появления первых таких ссылок.

### Повтор конкретного исходного сообщения во время публичной проверки

Для согласованного с владельцем восстановления оператор CT115 может запустить команду во время фазы `testing`. Укажите SHA проверяемого коммита, ID существующего проекта, ID первоначального сообщения, текущее поколение повтора и имя соответствующего примера из закрытого манифеста.

```sh
/opt/pero-cad/runtime/node-v22.23.5/bin/node /opt/pero-cad/deploy/authorize-original-retry.mjs --revision "$revision" \
  --project "$project" --turn "$turn" --generation "$generation" --case "$reference_case"
```

После этого владелец входит на обычный сайт и использует кнопку повтора под исходным сообщением. Действие привязано к содержимому сообщения, порядку вложений, владельцу и digest запущенного образа. Проверки исходного изделия выполняются перед сохранением редакции. Открытие приёма задач после проверки выпуска убирает временное разрешение. Успешная редакция сохраняется в БД при откате приложения.

Файл `secrets/web.env` доступен только серверному администратору. Ключ OpenCode подключается только к backend. В приглашении сотрудника нет прав на CT или GitHub. Перед заменой служебных файлов проверьте владельца каталога и сохраните предыдущую конфигурацию.

## Стенд staging

На `pve-nb` контейнер CT116 `pero-cad-staging` использует Ubuntu 24.04,
2 vCPU, 4 ГиБ RAM, 512 МиБ swap и 32 ГиБ на `local-zfs`. Для Docker включены
`nesting` и `keyctl`. Адрес `10.203.0.116/24` закреплён на `vmbr1` с
шлюзом `10.203.0.1` и DNS `1.1.1.1`.

На Proxmox `/etc/pero-network/service-lan.nft` разрешает вход от VPS
`10.200.200.1` на TCP 8787 и исходящие DNS, HTTP и HTTPS для CT116.
Скрипт `/usr/local/sbin/pero-service-network` проверяет и применяет правила.
[Bridge-фильтр](staging-isolation.nft) установлен как
`/etc/pero-network/cad-staging-isolation.nft` и загружается службой
`pero-cad-staging-isolation.service` перед стартом CT116 через drop-in
`pve-container@116.service`. На VPS `wg0` направляет `10.203.0.116/32` в
существующий пир, а Caddy загружает [отдельный сайт](staging-edge.Caddyfile)
через `import /etc/caddy/pero-cad-staging/site.caddy`. TLS использует
A-запись `cad-staging.peromebel.by`.

Для лимитов входа `BAZIS_WEB_PROXY_IP` указывает служебный адрес Caddy
`10.200.200.1`. Fastify принимает `X-Forwarded-*` от этого адреса. При
обновлении существующего развёртывания добавьте параметр в `secrets/web.env`
или обновите основной Compose из текущей ревизии.

Роль конструктора задаётся списком идентификаторов приглашений `BAZIS_WEB_SYSADMIN_HANDLES` в `secrets/web.env`. На CT116 приёмка использует `staging-tester`. Для рабочего выпуска укажите утверждённых системных администраторов и служебное приглашение `acceptance`, которым watcher проверяет создание и выгрузку модели.

Для уведомлений сборщиков добавьте в `secrets/web.env` полную группу `BAZIS_WEB_PUSH_VAPID_SUBJECT`, `BAZIS_WEB_PUSH_VAPID_PUBLIC_KEY` и `BAZIS_WEB_PUSH_VAPID_PRIVATE_KEY`. Для `SUBJECT` используйте HTTPS-адрес сервиса или служебный `mailto:`. Ключи P-256 должны относиться к одной паре. Стенд и рабочий домен используют разные пары, каждая хранится вместе с защищённой конфигурацией своего окружения. После замены ключей устройствам потребуется заново включить уведомления. Отсутствие всей группы оставляет уведомления выключенными. Для установленной PWA нужен исходящий HTTPS к `*.push.apple.com`, `fcm.googleapis.com` и `updates.push.services.mozilla.com`. [Apple Web Push](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers) · [VAPID](https://www.rfc-editor.org/rfc/rfc8292.html)

При установке выполнить в CT116 `bash install-staging.sh` из каталога
`infra/deploy`. Скрипт устанавливает Node.js в `/opt/pero-cad-staging/runtime`,
создаёт отдельные учётные данные Compose и приглашение
`/opt/pero-cad-staging/secrets/staging-tester.invite`. Ключ Go подключается
через `secrets/go.env` с правами 0600. При использовании общего ключа
запросы стенда учитываются в квоте рабочего сайта. Docker должен иметь
`read:packages` для трёх пакетов `pero-cad-staging-*`.

Фирменные WOFF2 на staging размещаются в `/opt/pero-cad-staging/brand-fonts`.
Контейнер читает их из этого каталога с проверкой размеров и SHA-256 по
[манифесту](../../apps/web/pwa/brand-fonts.json). Доступ к файлам нужен группе
1000, например при режиме 0440 и владельце `root:1000`. Установка с пустым
каталогом использует запасные гарнитуры.

```sh
systemctl start pero-cad-staging-watch.service
systemctl enable --now pero-cad-staging-watch.timer
/opt/pero-cad-staging/runtime/node-v22.23.5/bin/node /opt/pero-cad-staging/deploy/staging-watch.mjs --status
journalctl -u pero-cad-staging-watch.service -n 30
```

В статусе `running` показывает SHA, digest и идентификаторы двух
запущенных контейнеров. Сверяйте их до и после браузерного сценария
`mini` из [руководства приёмки](../../scripts/acceptance/README.md).
При переключении БД стенда хранится в томе `pero-cad-staging_pgdata`.
Дамп перед переключением доступен в `state/pre-deploy.dump`. После сбоя
запуска watcher возвращает последнюю рабочую пару и оставляет дамп для
восстановления. После устранения причины повторите запуск командой
`/opt/pero-cad-staging/runtime/node-v22.23.5/bin/node /opt/pero-cad-staging/deploy/staging-watch.mjs --force-retry`.

## Ретранслятор OpenAI

OpenAI отклоняет запросы из Беларуси по региону. Ретранслятор на VPS принимает запросы профилей OpenAI от стенда, рабочего сайта и локальной разработки и передаёт их в `api.openai.com` через туннель Windscribe (Нидерланды). Ключ OpenAI остаётся в `secrets/web.env` своего стенда. Настройки приложения описаны в разделе [«Модели в разделе „Мебель по фото“»](../../docs/local-site.md#модели-в-разделе-мебель-по-фото), устройство механизма целиком и порядок работы с ним — в [OPENAI_RELAY.md](../../OPENAI_RELAY.md).

Службы на VPS `edge.peromebel.by`:

- `wg-quick@pero-relay` держит туннель Windscribe по `/etc/wireguard/pero-relay.conf` из шаблона [pero-relay.conf.example](pero-relay.conf.example). Без строки DNS и с `Table = off`: маршрут по умолчанию, `wg0` и NetBird остаются как были. `PersistentKeepalive = 25` не даёт сессии устареть за простой: без него первый запрос после паузы ждёт новый хендшейк и обрывается. Drop-in [wg-quick@pero-relay.restart.conf](wg-quick@pero-relay.restart.conf) перезапускает туннель после сбоя при загрузке: штатный `wg-quick@.service` этого не делает.
- `pero-relay-guard` по скрипту [pero-relay-guard.sh](pero-relay-guard.sh) разрешает пользователю `pero-relay` выбирать маршрут только по таблице 358, где всегда лежит blackhole. Туннель добавляет в таблицу маршрут по умолчанию. Без туннеля трафик ретранслятора глохнет, а не уходит напрямую. IPv6 для этого пользователя закрыт. Скрипт запускает только служба: вручную `add` и `del` вызывайте при остановленном `caddy-pero-relay` — пока правила нет, сокеты пользователя идут напрямую.
- `caddy-pero-relay` запускает второй экземпляр Caddy от пользователя `pero-relay` по [openai-relay-inner.Caddyfile](openai-relay-inner.Caddyfile) и слушает `127.0.0.1:18080`. Соединение с OpenAI ждёт до 20 с вместо стандартных 3 с: так запрос переживает возобновление хендшейка туннеля, а не получает 502.
- Основной Caddy подключает `/etc/caddy/pero-relay/site.caddy` из [openai-relay.Caddyfile](openai-relay.Caddyfile): пропускает `/v1/*` только с заголовком `X-Pero-Relay-Key`, снимает заголовок до передачи и отвечает 404 всем остальным. Журналирование доступа выключено. Ошибки недоступного внутреннего экземпляра сайт отвечает своим обработчиком `handle_errors`: без него Caddy записывает ошибку 5xx в журнал вместе со всеми заголовками запроса. Поэтому для основного Caddy не включайте уровень debug и журнал доступа.

### Установка на VPS

1. Пользователь и файлы из каталога `infra/deploy`:

   ```sh
   useradd --system --user-group --no-create-home --shell /usr/sbin/nologin pero-relay
   install -d -m 755 /etc/caddy/pero-relay
   install -m 640 -o root -g caddy openai-relay.Caddyfile /etc/caddy/pero-relay/site.caddy
   install -m 640 -o root -g pero-relay openai-relay-inner.Caddyfile /etc/caddy/pero-relay/inner.Caddyfile
   install -m 755 pero-relay-guard.sh /usr/local/sbin/pero-relay-guard
   install -m 644 pero-relay-guard.service caddy-pero-relay.service /etc/systemd/system/
   install -d /etc/systemd/system/wg-quick@pero-relay.service.d
   install -m 644 wg-quick@pero-relay.restart.conf /etc/systemd/system/wg-quick@pero-relay.service.d/restart.conf
   ```

2. Туннель. В кабинете Windscribe (Config Generator, WireGuard, Amsterdam) скачайте конфиг и перенесите `PrivateKey`, `Address`, `PublicKey`, `PresharedKey` и `Endpoint` в шаблон. Сохраните результат как `/etc/wireguard/pero-relay.conf` с владельцем `root` и режимом `0600`.
3. Секреты. Три значения командой `openssl rand -hex 32`: для стенда, рабочего сайта и локальной разработки. Запишите их в `/etc/caddy/pero-relay/keys.caddy` по образцу [openai-relay-keys.caddy.example](openai-relay-keys.caddy.example), владелец `root:caddy`, режим `0640`. Секрет своего стенда добавьте в `secrets/web.env` как `PERO_APPROVAL3D_OPENAI_RELAY_KEY`, локальный — в `.env.local`.
4. DNS. A-запись `relay.peromebel.by` с адресом `edge.peromebel.by`: без неё Caddy не получит сертификат.
5. Основной Caddy. Добавьте в `/etc/caddy/Caddyfile` строку `import /etc/caddy/pero-relay/site.caddy`, затем выполните `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` и `systemctl reload caddy`.
5. Запуск служб:

   ```sh
   systemctl daemon-reload
   systemctl enable --now pero-relay-guard wg-quick@pero-relay caddy-pero-relay
   ```

### Проверка ретранслятора

С VPS:

```sh
runuser -u pero-relay -- curl -s https://ipinfo.io/json   # Нидерланды, адрес Windscribe
curl -s https://ipinfo.io/json                             # Беларусь: остальной трафик VPS не изменился
runuser -u pero-relay -- ip route get 1.1.1.1              # dev pero-relay, table 358
ip rule show                                               # uidrange … lookup 358 раньше правил wg0 и NetBird
curl -s -o /dev/null -w '%{http_code}\n' https://relay.peromebel.by/v1/models   # 404 без секрета
systemctl stop wg-quick@pero-relay
runuser -u pero-relay -- curl -sS -m 10 -o /dev/null -w '%{http_code}\n' https://ipinfo.io/json   # ошибка сети и код 000, а не 200
systemctl start wg-quick@pero-relay
```

Со стенда после включения профилей OpenAI. Заголовки уходят в curl из временного файла, чтобы ключ не попадал в список процессов:

```sh
( set -a; . /opt/pero-cad-staging/secrets/web.env; set +a
  umask 077; d=$(mktemp -d)
  printf 'Authorization: Bearer %s\nX-Pero-Relay-Key: %s\n' "$PERO_APPROVAL3D_OPENAI_API_KEY" "$PERO_APPROVAL3D_OPENAI_RELAY_KEY" > "$d/headers"
  curl -s -o /dev/null -w '%{http_code}\n' -H @"$d/headers" https://relay.peromebel.by/v1/models   # 200
  rm -rf "$d" )
```

Тот же запрос после паузы в несколько минут тоже возвращает 200: туннель поддерживается в рабочем состоянии.

`systemctl stop wg-quick@pero-relay` останавливает только туннель: профили OpenAI отвечают «поставщик недоступен», профили Go работают как раньше. Для отзыва секрета удалите его из `keys.caddy` и выполните `systemctl reload caddy`. Новый конфиг Windscribe переносят в `/etc/wireguard/pero-relay.conf` тем же способом и выполняют `systemctl restart wg-quick@pero-relay`.
