#!/bin/sh
set -eu
mkdir -p /bundle/usr/bin /bundle/usr/share /bundle/usr/lib/x86_64-linux-gnu
cp /usr/bin/qemu-system-x86_64 /bundle/usr/bin/
cp -a /usr/share/qemu /usr/share/seabios /bundle/usr/share/
ldd /usr/bin/qemu-system-x86_64 > /qemu-dependencies
if grep -q 'not found' /qemu-dependencies; then exit 1; fi
awk '$2 == "=>" && $3 ~ /^\// {print $3}' /qemu-dependencies | while read -r lib; do
    cp -L "$lib" /bundle/usr/lib/x86_64-linux-gnu/
done
for lib in /usr/lib/x86_64-linux-gnu/qemu/accel-tcg-*.so; do
    [ -f "$lib" ] || continue
    mkdir -p /bundle/usr/lib/x86_64-linux-gnu/qemu
    cp "$lib" /bundle/usr/lib/x86_64-linux-gnu/qemu/
done
du -sh /bundle
