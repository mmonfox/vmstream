{ pkgs ? import <nixpkgs> { } }:
pkgs.qemu_kvm.overrideAttrs (o: {
  pname = "${o.pname}-vmstream";
  patches = (o.patches or [ ]) ++ [ ./qemu-vnc-refresh.patch ./qemu-tightpng-smooth.patch ./qemu-vnc-empty-job.patch ./qemu-vnc-busy-whole.patch ./qemu-virtio-gpu-swap-rb.patch ];
})
