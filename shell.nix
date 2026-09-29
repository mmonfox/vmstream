{ pkgs ? import <nixpkgs> { }, full ? true }:
pkgs.mkShell {
  packages = [
    pkgs.nodejs_24
    (import ./nix/qemu.nix { inherit pkgs; })
    pkgs.OVMF.fd
    pkgs.bubblewrap
    pkgs.socat
    pkgs.passt
    pkgs.nftables
  ] ++ pkgs.lib.optionals full [
    pkgs.chromium
    pkgs.sway-unwrapped
    pkgs.wf-recorder
    pkgs.ffmpeg-full
    pkgs.mediamtx
  ] ++ [
    pkgs.mtools
    pkgs.syslinux
    pkgs.dosfstools
    pkgs.e2fsprogs
    pkgs.unzip
    pkgs.gnupg
  ] ++ pkgs.lib.optionals full [
    pkgs.pkgsCross.mingw32.buildPackages.gcc
  ];
  shellHook = ''
    export VMSTREAM_ROOT="$PWD"
    export VMSTREAM_OVMF="${pkgs.OVMF.fd}/FV"
    export VMSTREAM_DATA="''${VMSTREAM_DATA:-$PWD/data}"
  '';
}
