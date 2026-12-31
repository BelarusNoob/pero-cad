#!/bin/sh
# Маршрут ретранслятора OpenAI: сокеты пользователя pero-relay выбирают маршрут по таблице 358,
# где всегда лежит blackhole, а wg-quick@pero-relay добавляет маршрут по умолчанию через туннель
# Windscribe. Правило привязано к пользователю, а не к меткам пакетов: внешний трафик самого туннеля
# и остальные службы VPS идут по общей таблице. IPv6 для этого пользователя закрыт.
# Установка: /usr/local/sbin/pero-relay-guard, режим 0755; вызывается одноимённой службой.
set -eu

usage() { echo "использование: pero-relay-guard add|del" >&2; exit 2; }
mode="${1:-}"
[ "$mode" = add ] || [ "$mode" = del ] || usage
uid="$(id -u pero-relay)"

if [ "$mode" = add ]; then
  ip rule del pref 106 2>/dev/null || true
  ip rule add pref 106 uidrange "$uid-$uid" lookup 358
  ip -6 rule del pref 106 2>/dev/null || true
  ip -6 rule add pref 106 uidrange "$uid-$uid" blackhole
  ip route replace blackhole default metric 10000 table 358
else
  ip rule del pref 106 2>/dev/null || true
  ip -6 rule del pref 106 2>/dev/null || true
  ip route flush table 358
fi
