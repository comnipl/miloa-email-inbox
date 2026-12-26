{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs =
    {
      self,
      nixpkgs,
      flake-utils,
    }:
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = import nixpkgs { inherit system; };
        pins = {
          workerd.version = "1.20261127.1";
          workerd.hash = "sha512-/7c3pJfyn9tg38nXEzLqdZPTwWolhlVOVyBv85FoWSmMPC23eQsFunRQAgsWi1Os/h1a6n3505MAChgqYrpq7w==";
          chromium.revision = "1255";
          chromium.browserVersion = "159.0.8154.6";
          chromium.chromeHash = "sha256-Gddc4+P4EfMzyIYeS4mTFXaXEqIuwCW1Ko17/Mnzmfk=";
          chromium.headlessShellHash = "sha256-pcaNqbYfyrcgiDvpZJKSpVzF1byesfwDzJBNk5Srh9Q=";
        };
        playwrightBrowsers =
          let
            inherit (pins.chromium) revision browserVersion;
            components = pkgs.playwright-driver.passthru.components;
            cft =
              {
                archive,
                hash,
                stripRoot,
              }:
              pkgs.fetchzip {
                url = "https://cdn.playwright.dev/builds/cft/${browserVersion}/linux64/${archive}";
                inherit hash stripRoot;
              };
          in
          pkgs.linkFarm "playwright-browsers-${revision}" [
            {
              name = "chromium-${revision}";
              path = components.chromium.overrideAttrs (_: {
                src = cft {
                  archive = "chrome-linux64.zip";
                  hash = pins.chromium.chromeHash;
                  stripRoot = true;
                };
              });
            }
            {
              name = "chromium_headless_shell-${revision}";
              path = components.chromium-headless-shell.overrideAttrs (_: {
                src = cft {
                  archive = "chrome-headless-shell-linux64.zip";
                  hash = pins.chromium.headlessShellHash;
                  stripRoot = false;
                };
              });
            }
          ];
        workerd = pkgs.stdenv.mkDerivation rec {
          pname = "workerd";
          inherit (pins.workerd) version;
          src = pkgs.fetchurl {
            url = "https://registry.npmjs.org/@cloudflare/workerd-linux-64/-/workerd-linux-64-${version}.tgz";
            inherit (pins.workerd) hash;
          };
          nativeBuildInputs = [ pkgs.autoPatchelfHook ];
          buildInputs = [ pkgs.stdenv.cc.cc.lib ];
          dontStrip = true;
          installPhase = "install -Dm755 bin/workerd $out/bin/workerd";
        };
        corepack = pkgs.stdenv.mkDerivation {
          name = "corepack";
          buildInputs = [ pkgs.nodejs_24 ];
          phases = [ "installPhase" ];
          installPhase = ''
            mkdir -p $out/bin
            corepack enable --install-directory=$out/bin
          '';
        };
        shellArgs = {
          env = pkgs.lib.optionalAttrs (system == "x86_64-linux") {
            MINIFLARE_WORKERD_PATH = "${workerd}/bin/workerd";
          };
          WRANGLER_SEND_METRICS = "false";

          packages = [
            pkgs.nodejs_24
            corepack
          ];
        };
      in
      {
        devShells.default = pkgs.mkShell (shellArgs // {
          name = "miloa-email-inbox";

          PLAYWRIGHT_BROWSERS_PATH =
            if system == "x86_64-linux" then "${playwrightBrowsers}" else "${pkgs.playwright-driver.browsers}";
          PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
          PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "1";
        });
      }
    );
}
