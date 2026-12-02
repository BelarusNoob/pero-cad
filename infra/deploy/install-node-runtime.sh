#!/usr/bin/env bash

node_runtime_matches() {
  local executable=$1 version=$2 actual
  [[ -f "$executable" && ! -L "$executable" && -x "$executable" ]] || return 1
  actual="$("$executable" --version)" || return 1
  [[ "$actual" == "$version" ]]
}

install_node_runtime() (
  set -euo pipefail
  umask 077
  root=$1
  version=v22.23.5
  image=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
  runtime="$root/runtime/node-$version"
  bin="$runtime/bin"
  installed="$bin/node"

  for directory in "$root" "$root/runtime" "$runtime" "$bin"; do
    if [[ -L "$directory" ]]; then
      printf 'Node runtime directory must not be a symlink: %s\n' "$directory" >&2
      return 1
    fi
  done
  if node_runtime_matches "$installed" "$version" 2>/dev/null; then
    printf '%s\n' "$installed"
    return
  fi

  mkdir -p -m 700 -- "$bin" || return
  work="$(mktemp -d -- "$bin/.node-copy.XXXXXXXX")" || return
  container=''
  cleanup_node_runtime() {
    local status=$?
    if [[ -n "$container" ]] && ! docker rm "$container" >/dev/null; then
      printf 'Could not remove temporary Node runtime container %s.\n' "$container" >&2
      status=1
    fi
    rm -f -- "$work/node" || status=1
    rmdir -- "$work" || status=1
    exit "$status"
  }
  trap cleanup_node_runtime EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  created="$(docker create --platform linux/amd64 --pull=missing "$image")" || return
  if [[ ! "$created" =~ ^[0-9a-f]{64}$ ]]; then
    printf 'Docker returned an invalid container ID for the Node runtime.\n' >&2
    return 1
  fi
  container=$created
  docker cp "$container:/usr/local/bin/node" "$work/node" >/dev/null || return
  if [[ ! -f "$work/node" || -L "$work/node" ]]; then
    printf 'The copied Node runtime must be a regular file.\n' >&2
    return 1
  fi
  chmod 700 -- "$work/node" || return
  if ! node_runtime_matches "$work/node" "$version"; then
    printf 'The copied Node runtime must report %s.\n' "$version" >&2
    return 1
  fi

  docker rm "$container" >/dev/null || return
  container=''
  # Подготовленный файл находится на той же ФС. Сбой до rename сохраняет прежний бинарник.
  mv -fT -- "$work/node" "$installed" || return
  printf '%s\n' "$installed"
)

install_node_runtime_main() {
  local expected_host
  if [[ "$#" != 1 ]]; then
    printf 'Usage: %s /opt/pero-cad|/opt/pero-cad-staging\n' "$0" >&2
    return 2
  fi
  case "$1" in
    /opt/pero-cad) expected_host=pero-cad ;;
    /opt/pero-cad-staging) expected_host=pero-cad-staging ;;
    *) printf 'Unknown PERO CAD installation directory.\n' >&2; return 2 ;;
  esac
  if [[ "$(id -u)" != 0 || "$(hostname)" != "$expected_host" ]]; then
    printf 'Run inside %s as root.\n' "$expected_host" >&2
    return 1
  fi
  install_node_runtime "$1"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  install_node_runtime_main "$@"
fi
