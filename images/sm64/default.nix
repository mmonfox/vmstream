{ pkgs ? import <nixpkgs> { config.allowUnfreePredicate = p: (p.pname or "") == "sm64ex"; }
, rom ? ../../data/sm64/baserom.us.z64 }:
let
  lib = pkgs.lib;
  game = (pkgs.sm64ex.override {
    _60fps = false;
    sm64baserom = { override = _: { romPath = rom; }; };
  }).overrideAttrs (old: {
    makeFlags = old.makeFlags ++ [ "BETTERCAMERA=1" "TEXTURE_FIX=1" ];
    postPatch = (old.postPatch or "") + ''
      substituteInPlace src/game/bettercamera.inc.h \
        --replace-fail "mouse_x * 16" "mouse_x * 82" \
        --replace-fail "mouse_y * 16" "mouse_y * 82"
      substituteInPlace src/menu/level_select_menu.c \
        --replace-fail "if ((++gDemoCountdown) == PRESS_START_DEMO_TIMER) {" "if (0) {"
    '';
  });
  config = pkgs.writeText "sm64config.txt" ''
    fullscreen true
    window_w 1024
    window_h 768
    vsync false
    texture_filtering 1
    master_volume 127
    music_volume 0
    sfx_volume 127
    env_volume 127
    key_a 0039 1103 ffff
    key_b 1101 0024 ffff
    key_start 001c 0001 ffff
    key_l 0010 ffff ffff
    key_r 0013 1102 ffff
    key_z 002a 0036 ffff
    key_cup 0148 ffff ffff
    key_cdown 0150 ffff ffff
    key_cleft 014b ffff ffff
    key_cright 014d ffff ffff
    key_stickup 0011 ffff ffff
    key_stickdown 001f ffff ffff
    key_stickleft 001e ffff ffff
    key_stickright 0020 ffff ffff
    stick_deadzone 16
    rumble_strength 0
    precache true
    bettercam_enable true
    bettercam_analog false
    bettercam_mouse_look true
    bettercam_invertx false
    bettercam_inverty false
    bettercam_xsens 50
    bettercam_ysens 50
    bettercam_aggression 0
    bettercam_pan_level 0
    bettercam_degrade 10
    skip_intro true
  '';
  sm64 = pkgs.writeShellScriptBin "sm64" ''
    set -eu
    dir="$HOME/.local/share/sm64ex"
    mkdir -p "$dir"
    [ -e "$dir/sm64config.txt" ] || install -m 0644 ${config} "$dir/sm64config.txt"
    export LD_LIBRARY_PATH=/run/opengl-driver/lib
    exec ${game}/bin/sm64ex --savepath "$dir" --fullscreen --skip-intro
  '';
  xinitrc = pkgs.writeText "xinitrc" ''
    ${pkgs.xorg.xset}/bin/xset s off -dpms
    ${pkgs.xorg.xsetroot}/bin/xsetroot -solid black
    while true; do ${sm64}/bin/sm64 > "$HOME/sm64.log" 2>&1 || sleep 2; done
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
        boot.kernelParams = [ "quiet" "loglevel=3" "psmouse.proto=imps" ];
        fileSystems."/" = { device = "/dev/disk/by-label/nixos"; fsType = "ext4"; autoResize = true; };
        networking = { hostName = "sm64"; useDHCP = false; usePredictableInterfaceNames = false; firewall.enable = true; };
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
          if [ "$(tty)" = /dev/tty1 ] && [ -z "''${DISPLAY:-}" ]; then exec startx ${xinitrc} -- -nolisten tcp -nocursor; fi
        '';
        environment.systemPackages = [ sm64 ];
      })
    ];
  }).config;
in
import (pkgs.path + "/nixos/lib/make-disk-image.nix") {
  inherit pkgs lib;
  config = system;
  format = "qcow2";
  diskSize = 8192;
  partitionTableType = "legacy";
  label = "nixos";
}
