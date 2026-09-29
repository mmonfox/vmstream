{ pkgs ? import <nixpkgs> { } }:
let
  chess = pkgs.writeShellScript "chess" ''
    (${pkgs.xdotool}/bin/xdotool search --sync --onlyvisible --class xboard windowmove 186 0 >/dev/null &)
    exec ${pkgs.xboard}/bin/xboard -fcp ${pkgs.gnuchess}/bin/gnuchess -size 80 -clockMode false -st 3 \
      -highlightLastMove true -showCoords true -popupExitMessage false -saveSettingsOnExit false \
      -messageSuppress "Right-clicking menu item or dialog text pops up help on it"
  '';
in
import ../kiosk.nix {
  inherit pkgs;
  name = "chess";
  command = "${chess}";
}
