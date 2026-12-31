#!/bin/busybox sh
set -eu
export PATH=/bin
/bin/busybox --install -s /bin
mount -t devtmpfs -o nosuid,noexec devtmpfs /dev
exec </dev/ttyS0 >/dev/ttyS0 2>&1
stty raw -echo
trap 'reboot -f' EXIT
mount -t proc proc /proc
mount -t sysfs sysfs /sys
while read -r module; do
    insmod "$module"
done </modules.list
for step in 1 2 3 4 5; do
    test ! -b /dev/vda || break
    sleep 1
done

# Оба источника входят в образ. Соединения с файловой системой хоста нет.
mount -t ext4 -o ro,noload,nosuid,nodev /dev/vda /guest
mount -o bind /app /guest/app
mount -o remount,bind,ro,nosuid,nodev,noexec /app /guest/app
mount -t proc -o nosuid,noexec,nodev proc /guest/proc
mount -t sysfs -o ro,nosuid,noexec,nodev sysfs /guest/sys
mount -o bind /dev /guest/dev
mount -t tmpfs -o size=64m,mode=1777,nosuid,nodev,noexec tmpfs /guest/tmp
mkdir -p /dev/shm
mount -t tmpfs -o size=32m,mode=1777,nosuid,nodev,noexec tmpfs /dev/shm

# Сбой смены прав завершает ВМ до запуска программы. Успех подтверждаем после выхода.
chroot /guest /usr/bin/env -i -C /app HOME=/tmp PATH=/usr/local/bin:/usr/bin:/bin \
    LC_ALL=C.UTF-8 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 NUMBA_NUM_THREADS=1 \
    /usr/bin/setpriv --reuid=65532 --regid=65532 --clear-groups --no-new-privs \
    --bounding-set=-all --inh-caps=-all --ambient-caps=-all \
    /usr/local/bin/python -I -B -X pycache_prefix=/app/code -u /app/pero_geometry/execute.py --vm
echo PERO_OK
