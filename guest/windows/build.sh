#!/bin/sh
set -eu
cd "$(dirname "$0")"
CC=${VMHELPER_CC:-i686-w64-mingw32-gcc}
"$CC" -Os -Wall -Wextra -ffreestanding -fno-stack-protector -fno-asynchronous-unwind-tables -nostdlib -mwindows \
  -Wl,-e,_entry -Wl,--no-insert-timestamp \
  -Wl,--major-subsystem-version,4,--minor-subsystem-version,0,--major-os-version,4,--minor-os-version,0 \
  -s -o vmhelper.exe vmhelper.c -lkernel32 -luser32 -lole32 -loleaut32 -lgcc
sha256sum vmhelper.exe
