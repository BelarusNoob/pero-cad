#!/usr/bin/env bash
set -euo pipefail

output="$1"
diagnostics="$2"
mkdir -p "$diagnostics"
for file in "$output"/acceptance.json "$output"/*.log; do
  if [[ -f "$file" ]]; then
    head -c 65536 "$file" > "$diagnostics/$(basename "$file")"
  fi
done
