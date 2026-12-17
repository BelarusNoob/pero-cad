#!/usr/bin/env bash
set -euo pipefail

[[ "$(id -u)" == 0 && "$(hostname)" == pero-cad-staging ]] || {
  echo 'Run inside CT116 as root.' >&2
  exit 1
}
source_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
root=/opt/pero-cad-staging
node_runtime="$(bash "$source_dir/install-node-runtime.sh" "$root")"
"$node_runtime" "$source_dir/bootstrap-secrets.mjs" --staging
install -d -m 700 "$root/deploy" "$root/migration-tools"
install -d -m 750 -o root -g 1000 "$root/verification"
install -d -m 750 -o root -g 1000 "$root/brand-fonts"
install -d -m 750 -o root -g 1000 "$root/knowledge"
for file in staging-watch.mjs watch-contract.mjs watch-runtime.mjs watch-acceptance.mjs check-provider.mjs; do
  install -m 700 "$source_dir/$file" "$root/deploy/$file"
done
for file in cad-backup.mjs cad-backup-files.mjs backup_web.mjs migration_schema.mjs migration_web.mjs migration-db.mjs archive-v1.mjs; do
  install -m 700 "$source_dir/$file" "$root/migration-tools/$file"
done
for file in db.compose.yaml compose.yaml staging.compose.yaml; do
  install -m 600 "$source_dir/$file" "$root/$file"
done
for file in pero-cad-staging-watch.service pero-cad-staging-watch.timer; do
  install -m 644 "$source_dir/$file" "/etc/systemd/system/$file"
done
systemctl daemon-reload
