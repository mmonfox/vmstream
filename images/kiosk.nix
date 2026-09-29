{ pkgs ? import <nixpkgs> { }, name, command, pointer ? "tablet", packages ? [ ], modules ? [ ], freeSpace ? "1024M" }:
let
  lib = pkgs.lib;
  xinitrc = pkgs.writeText "xinitrc" ''
    ${pkgs.xset or pkgs.xorg.xset}/bin/xset s off -dpms
    ${pkgs.xsetroot or pkgs.xorg.xsetroot}/bin/xsetroot -solid black
    while true; do ${command} > "$HOME/${name}.log" 2>&1 || sleep 2; done
  '';
  system = (import (pkgs.path + "/nixos/lib/eval-config.nix") {
    system = pkgs.stdenv.hostPlatform.system;
    modules = [
      ({ modulesPath, ... }: {
        imports = [ (modulesPath + "/profiles/qemu-guest.nix") (modulesPath + "/profiles/minimal.nix") ];
        system.stateVersion = "26.05";
        boot.loader.grub = { enable = true; device = "/dev/sda"; };
        boot.loader.timeout = 0;
        boot.initrd.availableKernelModules = [ "ahci" "ata_piix" "sd_mod" "sr_mod" ];
        boot.kernelParams = [ "quiet" "loglevel=3" ] ++ lib.optional (pointer == "ps2") "psmouse.proto=imps";
        fileSystems."/" = { device = "/dev/disk/by-label/nixos"; fsType = "ext4"; autoResize = true; };
        networking = { hostName = name; useDHCP = false; usePredictableInterfaceNames = false; firewall.enable = true; };
        environment.etc."asound.conf".text = ''
          pcm.!default { type plug slave.pcm "hw:0,0" }
          ctl.!default { type hw card 0 }
        '';
        systemd.services.vmstream-sound = {
          wantedBy = [ "multi-user.target" ];
          path = [ pkgs.alsa-utils pkgs.coreutils ];
          serviceConfig = { Type = "oneshot"; RemainAfterExit = true; };
          script = ''
            for i in $(seq 50); do [ -e /dev/snd/controlC0 ] && break; sleep 0.2; done
            alsactl init >/dev/null 2>&1 || true
            for c in Master PCM Front Speaker Headphone 'Line Out'; do amixer -q sset "$c" 90% unmute 2>/dev/null || true; done
          '';
        };
        documentation.enable = false;
        nix.enable = false;
        hardware.graphics.enable = true;
        services.pulseaudio.enable = false;
        systemd.tmpfiles.rules = [ "d /home/player 0700 player users -" ];
        users.users.player = { isNormalUser = true; uid = 1000; extraGroups = [ "video" "audio" "input" ]; };
        services.getty.autologinUser = "player";
        services.xserver = {
          enable = true;
          videoDrivers = [ "modesetting" ];
          displayManager.startx.enable = true;
          xkb.layout = "us";
          resolutions = [ { x = 1024; y = 768; } ];
          serverFlagsSection = ''
            Option "BlankTime" "0"
            Option "StandbyTime" "0"
            Option "SuspendTime" "0"
            Option "OffTime" "0"
          '';
        };
        services.displayManager.enable = lib.mkForce false;
        services.libinput = { enable = true; mouse = { accelProfile = "flat"; accelSpeed = "0"; middleEmulation = false; }; };
        environment.loginShellInit = ''
          if [ "$(tty)" = /dev/tty1 ] && [ -z "''${DISPLAY:-}" ]; then exec startx ${xinitrc} -- -nolisten tcp; fi
        '';
        environment.systemPackages = packages;
      })
    ] ++ modules;
  }).config;
in
import (pkgs.path + "/nixos/lib/make-disk-image.nix") {
  inherit pkgs lib;
  diskSize = "auto";
  additionalSpace = freeSpace;
  config = system;
  format = "qcow2";
  partitionTableType = "legacy";
  label = "nixos";
}
