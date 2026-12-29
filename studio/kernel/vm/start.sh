#!/bin/sh
set -eu
test "$#" -eq 0
test "$(id -u)" -eq 65532
test "$(id -g)" -eq 65532
exec /usr/bin/qemu-system-x86_64 \
    -no-user-config -nodefaults -no-reboot -machine pc \
    -accel tcg,thread=single,tb-size=128 -cpu max -smp 1 -m 1024 \
    -display none -monitor none -nic none \
    -sandbox on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny \
    -chardev stdio,id=term,signal=off -serial chardev:term \
    -kernel /vm/linux -initrd /vm/initial.cpio \
    -append 'console=ttyS0,115200 rdinit=/init quiet loglevel=0 panic=-1 reboot=k' \
    -drive if=none,id=cad,format=raw,file=/vm/root.ext4,readonly=on \
    -device virtio-blk-pci,drive=cad
