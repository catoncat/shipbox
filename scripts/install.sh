#!/bin/sh
# Installs or upgrades Shipbox for the current user on macOS or Linux. No root needed.
# Build output of scripts/build-release.ts, which fills in the values below.
set -eu

VERSION='@VERSION@'
SHA256='@SHA256@'
BUN_VERSION='@BUN_VERSION@'

fail() { echo "Error: $*" >&2; exit 1; }

bun_package() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) echo bun-darwin-aarch64 ;;
    Darwin-x86_64) if sysctl -n machdep.cpu.leaf7_features 2>/dev/null | grep -q AVX2; then echo bun-darwin-x64; else echo bun-darwin-x64-baseline; fi ;;
    Linux-aarch64|Linux-arm64) echo bun-linux-aarch64 ;;
    Linux-x86_64) if grep -q avx2 /proc/cpuinfo; then echo bun-linux-x64; else echo bun-linux-x64-baseline; fi ;;
    *) fail "Shipbox runs on macOS and Linux with an x86-64 or ARM64 processor, not on $(uname -s) $(uname -m)." ;;
  esac
}

# Everything runs from here, so a download that breaks off halfway does nothing.
main() {
  [ "$(id -u)" != 0 ] || [ -n "${SHIPBOX_ALLOW_ROOT:-}" ] || fail 'Run this as the user who owns your code, without sudo. Set SHIPBOX_ALLOW_ROOT=1 if that is root.'
  for tool in curl tar gzip; do command -v "$tool" >/dev/null || fail "$tool is missing."; done
  if [ -e /etc/alpine-release ]; then fail 'Alpine is not supported here. For an inbox server, use the Docker image.'; fi
  base=${SHIPBOX_DOWNLOAD_URL:-https://github.com/catoncat/shipbox/releases/download/v$VERSION}
  prefix=$HOME/.local/share/shipbox
  dir=$prefix/versions/$VERSION

  if [ ! -d "$dir" ]; then
    mkdir -p "$prefix/versions"
    temp=$(mktemp -d "$prefix/versions/.unpack-XXXXXX")
    trap 'rm -rf "$temp"' EXIT
    trap 'exit 130' INT TERM
    echo "Downloading Shipbox $VERSION"
    curl -fsSL -o "$temp/shipbox.tar.gz" "$base/shipbox-$VERSION.tar.gz"
    if command -v sha256sum >/dev/null; then sum=$(sha256sum "$temp/shipbox.tar.gz"); else sum=$(shasum -a 256 "$temp/shipbox.tar.gz"); fi
    [ "${sum%% *}" = "$SHA256" ] || fail 'The downloaded file is damaged. Try again.'
    mkdir "$temp/app"
    tar -xzf "$temp/shipbox.tar.gz" -C "$temp/app"
    mkdir "$temp/app/bin"
    if [ "$("$prefix/current/bin/bun" --version 2>/dev/null)" = "$BUN_VERSION" ]; then
      ln "$prefix/versions/$(basename "$(readlink "$prefix/current")")/bin/bun" "$temp/app/bin/bun"
    else
      package=$(bun_package)
      echo "Downloading Bun $BUN_VERSION, which runs Shipbox"
      curl -fsSL "${SHIPBOX_NPM_REGISTRY:-https://registry.npmjs.org}/@oven/$package/-/$package-$BUN_VERSION.tgz" | tar -xzf - -C "$temp"
      mv "$temp/package/bin/bun" "$temp/app/bin/bun"
      chmod 755 "$temp/app/bin/bun"
    fi
    "$temp/app/bin/bun" --version >/dev/null || fail 'Bun does not run on this system.'
    mv "$temp/app" "$dir"
    rm -rf "$temp"
    trap - EXIT INT TERM
  fi

  command -v git >/dev/null || echo 'Note: install git before you let Shipbox start agents.'
  exec "$dir/bin/bun" "$dir/packages/cli/src/main.ts" activate </dev/null
}

main
