#!/usr/bin/env bash
# Установка на действующую студию CT115 без изменения контейнеров, Compose и секретов.
set -euo pipefail
[[ "$(id -u)" == 0 && "$(hostname)" == pero-cad ]] || { echo 'Run in CT115 as root.' >&2; exit 1; }
root=/opt/pero-cad
source_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
test -s "$root/state/watch.json"
test -s "$root/state/release.env"
for unit in pero-cad-watch.timer pero-cad-watch.service; do
  [[ "$(systemctl show --property=ActiveState --value "$unit")" == inactive ]]
done
node_runtime="$(bash "$source_dir/install-node-runtime.sh" "$root")"
for file in watch.mjs watch-contract.mjs watch-runtime.mjs watch-acceptance.mjs watch-studio.mjs backup-studio.sh; do
  install -m 700 "$source_dir/$file" "$root/deploy/$file"
done
install -m 644 "$source_dir/pero-cad-watch.timer" /etc/systemd/system/pero-cad-watch.timer
drop=/etc/systemd/system/pero-cad-watch.service.d
install -d -m 755 "$drop"
printf '[Service]\nWorkingDirectory=%s\nExecStart=\nExecStart=%s %s/deploy/watch-studio.mjs\nTimeoutStartSec=infinity\nUMask=0077\n' \
  "$root" "$node_runtime" "$root" > "$drop/studio.conf"
systemctl daemon-reload
echo 'Adopt the current release and verify the no-op before enabling the timer.'
