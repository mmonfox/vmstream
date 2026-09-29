FROM docker.io/nixos/nix:latest

RUN nix-channel --add https://nixos.org/channels/nixos-unstable nixpkgs && nix-channel --update
WORKDIR /vmstream
COPY shell.nix ./
COPY nix ./nix
RUN nix-build shell.nix --arg full false -A inputDerivation -o /nix/var/nix/gcroots/vmstream-tools \
 && nix-shell --arg full false --run true && nix-collect-garbage >/dev/null
COPY . .

ENV VMSTREAM_DATA=/data \
    XDG_CONFIG_HOME=/data/config \
    XDG_RUNTIME_DIR=/run/vmstream \
    VMSTREAM_BIND=0.0.0.0 \
    VMSTREAM_LAUNCHER=spawn
VOLUME /data
EXPOSE 8080
STOPSIGNAL SIGTERM
CMD ["nix-shell", "--arg", "full", "false", "--run", "mkdir -p \"$XDG_RUNTIME_DIR\" /data && exec node bin/vmstream run"]
