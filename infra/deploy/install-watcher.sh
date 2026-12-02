#!/usr/bin/env bash
set -euo pipefail
[[ "$(id -u)" == 0 && "$(hostname)" == pero-cad ]] || { echo 'Run in CT115 as root.' >&2; exit 1; }
source_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
root=/opt/pero-cad
for file in web.env opencode.env db.env go.env acceptance.invite; do test -s "$root/secrets/$file"; done
node_runtime="$(bash "$source_dir/install-node-runtime.sh" "$root")"
"$node_runtime" "$source_dir/bootstrap-secrets.mjs"
install -d -m 700 "$root/deploy" "$root/state" "$root/reports" "$root/migration-tools"
install -d -m 750 -o root -g 1000 "$root/verification"
for file in watch.mjs watch-contract.mjs watch-runtime.mjs watch-acceptance.mjs accept-release.sh check-provider.mjs verify-migrated-project.mjs authorize-original-retry.mjs; do
  install -m 700 "$source_dir/$file" "$root/deploy/$file"
done
for file in cad-backup.mjs cad-backup-files.mjs backup_web.mjs migration_schema.mjs migration_web.mjs migration-db.mjs archive-v1.mjs; do
  install -m 700 "$source_dir/$file" "$root/migration-tools/$file"
done
for file in compose.yaml db.compose.yaml; do install -m 600 "$source_dir/$file" "$root/$file"; done
for file in pero-cad-watch.service pero-cad-watch.timer backup-pero-cad.service backup-pero-cad.timer; do
  install -m 644 "$source_dir/$file" "/etc/systemd/system/$file"
done
systemctl daemon-reload
echo 'Release watcher installed. Start its timer after initial acceptance.'
