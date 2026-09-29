{ pkgs ? import <nixpkgs> { }, files ? ../../data/minecraft/files }:
let
  lib = pkgs.lib;
  game = builtins.path { path = files; name = "minecraft-files"; };
  launch = builtins.fromJSON (builtins.readFile "${game}/launch.json");
  jre = pkgs.jdk25;
  runtimeLibs = with pkgs; [
    libGL libglvnd vulkan-loader mesa alsa-lib libpulseaudio udev flite
    xorg.libX11 xorg.libXext xorg.libXcursor xorg.libXrandr xorg.libXxf86vm xorg.libXi xorg.libXinerama xorg.libXrender xorg.libXtst
    libxkbcommon wayland stdenv.cc.cc.lib zlib
  ];
  options = pkgs.writeText "options.txt" ''
    renderDistance:5
    simulationDistance:5
    graphicsMode:0
    ao:false
    renderClouds:"false"
    particles:2
    entityShadows:false
    biomeBlendRadius:0
    mipmapLevels:0
    maxFps:30
    enableVsync:false
    fullscreen:false
    guiScale:2
    fov:0.0
    autoJump:true
    gamma:1.0
    toggleCrouch:true
    mouseSensitivity:0.87
    narrator:0
    tutorialStep:none
    joinedFirstServer:true
    onboardAccessibility:false
    skipMultiplayerWarning:true
    soundCategory_music:0.5
    telemetryOptInExtra:false
    pauseOnLostFocus:false
    panoramaScrollSpeed:0.0
    hideSplashTexts:true
    realmsNotifications:false
  '';
  classpath = lib.concatStringsSep ":" (map (p: "${game}/${p}") launch.classpath);
  helperMod = pkgs.runCommand "vmhelper-mod" { nativeBuildInputs = [ jre ]; } ''
    mkdir -p classes checks $out
    cp ${./helper/VmHelper.java} VmHelper.java
    cp ${./helper/Feed.java} Feed.java
    javac --release 25 -nowarn -d classes -cp ${classpath} VmHelper.java Feed.java
    cp ${./helper/VmHelperTest.java} VmHelperTest.java
    javac --release 25 -nowarn -d checks -cp classes:${classpath} VmHelperTest.java
    java -cp checks:classes:${classpath} io.vmstream.helper.VmHelperTest
    cp ${./helper/fabric.mod.json} classes/fabric.mod.json
    (cd classes && jar cf $out/vmhelper.jar .)
  '';
  lock = builtins.fromJSON (builtins.readFile ./lock.json);
  mods = pkgs.runCommand "minecraft-mods" { } ''
    mkdir -p $out
    ${lib.concatMapStringsSep "\n" (m: "ln -s ${game}/mods/${lib.escapeShellArg m.file} $out/") lock.mods}
    ln -s ${helperMod}/vmhelper.jar $out/
  '';
  minecraft = pkgs.writeShellScriptBin "minecraft" ''
    set -eu
    dir="$HOME/.minecraft"
    mkdir -p "$dir"
    ln -sfn ${mods} "$dir/mods"
    [ -e "$dir/options.txt" ] || install -m 0644 ${options} "$dir/options.txt"
    name="''${MC_NAME:-player1}"
    export LD_LIBRARY_PATH=/run/opengl-driver/lib:${lib.makeLibraryPath runtimeLibs}
    export ALSOFT_DRIVERS=alsa
    cd "$dir"
    exec ${jre}/bin/java -Xms1G -Xmx2G -XX:+UseG1GC \
      -Dorg.lwjgl.system.SharedLibraryExtractDirectory=lwjgl \
      -Djava.io.tmpdir="$dir/tmp" \
      ${lib.concatStringsSep " " (map lib.escapeShellArg launch.jvm)} \
      -cp ${classpath} \
      ${launch.mainClass} \
      --username "$name" --version ${launch.minecraft} --gameDir "$dir" \
      --assetsDir ${game}/assets --assetIndex ${launch.assetIndex} \
      --uuid 00000000000000000000000000000000 --accessToken 0 --userType legacy --versionType release \
      --width 1024 --height 768
  '';
  xinitrc = pkgs.writeText "xinitrc" ''
    ${pkgs.xorg.xset}/bin/xset s off -dpms
    ${pkgs.xorg.xsetroot}/bin/xsetroot -solid black
    ${pkgs.coreutils}/bin/stty -F /dev/ttyS0 115200 raw -echo -echoe -echok 2>/dev/null || true
    while true; do mkdir -p "$HOME/.minecraft/tmp"; ${minecraft}/bin/minecraft > "$HOME/minecraft.log" 2>&1 || sleep 2; done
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
        boot.kernelModules = [ "virtio_console" ];
        services.udev.extraRules = ''
          SUBSYSTEM=="virtio-ports", ATTR{name}=="vmstream.feed", OWNER="player", MODE="0600"
        '';
        fileSystems."/" = { device = "/dev/disk/by-label/nixos"; fsType = "ext4"; autoResize = true; };
        networking = {
          hostName = "minecraft"; useDHCP = false; usePredictableInterfaceNames = false;
          firewall = { enable = true; trustedInterfaces = [ "eth1" ]; };
        };
        systemd.tmpfiles.rules = [ "d /run/vmstream-lan 0755 player users -" "d /home/player 0700 player users -" ];
        systemd.paths.vmstream-lan = { wantedBy = [ "multi-user.target" ]; pathConfig.PathChanged = "/run/vmstream-lan/vm"; };
        systemd.services.vmstream-lan = {
          path = [ pkgs.iproute2 pkgs.coreutils ];
          serviceConfig.Type = "oneshot";
          script = ''
            n=$(head -c 1 /run/vmstream-lan/vm)
            case "$n" in 1|2|3|4) ;; *) exit 0 ;; esac
            ip link set eth1 down
            ip link set eth1 address 02:76:6d:6c:00:0$n
            ip addr flush dev eth1
            ip addr add 10.77.0.$n/24 dev eth1
            ip link set eth1 up
            ip route replace 224.0.0.0/4 dev eth1
          '';
        };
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
            { aplay -l; amixer scontents; aplay -q -D default -d 1 -f S16_LE -r 48000 -c 2 /dev/zero && echo "default opens"; } > /var/log/vmstream-sound.txt 2>&1 || true
          '';
        };
        documentation.enable = false;
        nix.enable = false;
        hardware.graphics.enable = true;
        services.pulseaudio.enable = false;
        users.users.player = { isNormalUser = true; uid = 1000; extraGroups = [ "video" "audio" "input" "dialout" ]; };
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
        environment.systemPackages = [ minecraft ];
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
