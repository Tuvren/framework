{ pkgs, ... }:
let
  # Use the upstream security release until devenv-nixpkgs rolling carries it.
  bun = pkgs.bun.overrideAttrs (
    final: previous: {
      version = "1.4.5";
      passthru = previous.passthru // {
        sources = builtins.mapAttrs (
          _: { archive, hash }:
          pkgs.fetchurl {
            url = "https://github.com/oven-sh/bun/releases/download/bun-v${final.version}/${archive}.zip";
            inherit hash;
          }
        ) {
          aarch64-darwin = {
            archive = "bun-darwin-aarch64";
            hash = "sha256-tda8LhPK8U5XyJZh6J79Bz/xYWW0G/5DiCYWQQYJzRA=";
          };
          aarch64-linux = {
            archive = "bun-linux-aarch64";
            hash = "sha256-GGVqO/DqVkH1eWrkITt1JVV5pwoP3tLzN5M3hVaM34Q=";
          };
          x86_64-linux = {
            archive = "bun-linux-x64-baseline";
            hash = "sha256-3LI6GKHC//EtV7zvaW27tC62f94p9DgW7LWVRZokxGM=";
          };
        };
      };
    }
  );
in
{
  languages.rust = {
    enable = true;
    toolchainFile = ./rust-toolchain.toml;
  };

  # Go and Python ride nixpkgs' current default toolchains, reproducible via
  # devenv.lock rather than an in-file version pin (unlike Rust, whose
  # rust-toolchain.toml is authoritative). If a future nixpkgs bump moves the
  # provided Go below the root go.work's `go` directive (or shifts Python in a
  # way uv.lock resolution rejects), pin explicitly via languages.go.package /
  # languages.python.version at that point.
  languages.go.enable = true;

  # Dart rides the nixpkgs default SDK for the same reason as Go/Python
  # above; the root pubspec.yaml workspace plus the committed pubspec.lock
  # own dependency truth for the dart/ implementation line.
  languages.dart.enable = true;

  languages.python = {
    enable = true;
    uv.enable = true;
  };

  services.postgres = {
    enable = true;
    package = pkgs.postgresql_17;
    initialDatabases = [
      {
        name = "tuvren_runtime";
      }
    ];
  };

  packages = [
    (pkgs.writeShellScriptBin "bazel" ''exec ${pkgs.bazelisk}/bin/bazelisk "$@"'')
    bun
    pkgs.buf
    pkgs.nodejs_26
    pkgs.protobuf
    # kernel-testkit's production-path isolation test spawns `rg`; declare it
    # here so the dependency is hermetic instead of ambient host tooling
    # (absent on CI runners inside `devenv shell`).
    pkgs.ripgrep
    pkgs.weaver
  ];
}
