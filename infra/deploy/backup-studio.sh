#!/usr/bin/env bash
# Запуск только после резервирования свободного окна под блокировкой watch.lock.
set -euo pipefail
umask 077
[[ "$(pwd -P)" == /opt/pero-cad && "$(hostname)" == pero-cad && "$(id -u)" == 0 ]]
[[ "$#" == 2 && "$1" =~ ^[0-9a-f]{40}$ && "$2" =~ ^[0-9a-f]{40}$ ]]

# Две завершённые копии плюс временная на период проверки. Здесь нет ручных архивов.
root=state/studio-backups
[[ ! -L "$root" ]]
install -d -m 700 "$root"
clear_slot() {
  local dir="$1"
  [[ ! -L "$dir" ]] || return 1
  [[ -e "$dir" ]] || return 0
  rm -f -- "$dir"/{before.dump,objects.tgz,release.env,compose.yaml,db.compose.yaml,revisions,SHA256SUMS}
  rmdir -- "$dir"
}

clear_slot "$root/incoming"
mkdir -m 700 "$root/incoming"
cp state/release.env compose.yaml db.compose.yaml "$root/incoming/"
printf '%s\n%s\n' "$1" "$2" > "$root/incoming/revisions"
pg=pero-cad-postgres-1
docker exec "$pg" sh -ec 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$root/incoming/before.dump"
docker exec -i "$pg" pg_restore -l < "$root/incoming/before.dump" >/dev/null
mount="$(docker volume inspect --format '{{.Mountpoint}}' pero-cad_cadobjects)"
[[ "$mount" == /* && "$mount" != / && -d "$mount/studio-private" ]]
tar -czf "$root/incoming/objects.tgz" -C "$mount" .
(
  cd "$root/incoming"
  tar -tzf objects.tgz >/dev/null
  sha256sum before.dump objects.tgz release.env compose.yaml db.compose.yaml revisions > SHA256SUMS
  sha256sum -c --status SHA256SUMS
  sync -f .
)
# Если процесс прервали после первого переименования, предыдущую копию оставляем на месте.
if [[ -d "$root/current" ]]; then
  [[ ! -L "$root/current" ]]
  clear_slot "$root/previous"
  mv -T -- "$root/current" "$root/previous"
fi
mv -T -- "$root/incoming" "$root/current"
sync -f "$root"
