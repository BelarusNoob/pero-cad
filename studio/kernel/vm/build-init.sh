#!/bin/sh
set -eu
# Диск можно повторно использовать только при совпадении зафиксированных зависимостей.
expected="$(awk '$2 == "/cad/app/requirements-linux-py312.txt" { print $1 }' /src/base.sha256)"
test -n "$expected"
echo "$expected  /src/requirements-linux-py312.txt" | sha256sum -c -
kver="$(basename "$(ls -d /kernel/lib/modules/*amd64)")"
depmod -b /kernel "$kver"
mkdir -p /out /early/bin /early/dev /early/sys /early/proc /early/guest /early/drivers
cp /kernel/boot/vmlinuz-"$kver" /out/linux
chmod 0444 /out/linux
cp /bin/busybox /early/bin/busybox
cp /src/init.sh /early/init
chmod 0555 /early/init

for module in virtio_pci virtio_blk ext4; do
    modprobe --show-depends --dirname /kernel --set-version "$kver" "$module" >> /deps
done
awk '$1 == "insmod" && !seen[$2]++ {print $2}' /deps > /module-paths
: >/early/modules.list
while read -r file; do
    target="/drivers/$(basename "$file")"
    cp "$file" "/early$target"
    echo "$target" >>/early/modules.list
done </module-paths
cat /early/modules.list
cd /early
find . -print0 | cpio --null -o -H newc > /out/initial.cpio
ls -lh /out
