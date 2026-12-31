#!/usr/bin/env bash
# Downloads every driver's source, at a fixed version, checking each against a known checksum.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$1
cd "$SRC"
MIRROR=${UBUNTU_MIRROR:-http://archive.ubuntu.com/ubuntu}
mkdir -p dl
ubuntu() { # folder, pool path of the .dsc, files…: the distribution's source with its fixes applied
  local to=$1 pool=$2 dsc=$3; shift 3
  [ -d "$to" ] && return
  for f in "$dsc" "$@"; do [ -f "dl/$f" ] || curl -fsSL --retry 3 -o "dl/$f" "$MIRROR/pool/$pool/${f//+/%2B}"; done
  (cd dl && grep -E " ($(printf '%s\n' "$dsc" "$@" | sed 's/[.+]/\\&/g' | paste -sd'|'))\$" "$HERE/SHA256SUMS" | sha256sum -c --quiet)
  dpkg-source --no-check -x "dl/$dsc" "$to" > /dev/null
}
file() { # folder, pool path
  [ -d "$1" ] && return
  local f; f=$(basename "$2")
  [ -f "dl/$f" ] || curl -fsSL --retry 3 -o "dl/$f" "$MIRROR/pool/${2//+/%2B}"
  (cd dl && grep -F " $f" "$HERE/SHA256SUMS" | sha256sum -c --quiet)
  mkdir "$1" && tar xf "dl/$f" -C "$1" --strip-components=1
}
github() { # folder, repository, commit
  [ -d "$1" ] && return
  git init -q "$1" && git -C "$1" fetch -q --depth 1 "https://github.com/$2" "$3" && git -C "$1" checkout -q FETCH_HEAD
}
while read -r kind args; do
  # shellcheck disable=SC2086
  case $kind in ubuntu | file | github) $kind $args < /dev/null ;; esac
done < "$HERE/sources.txt"
