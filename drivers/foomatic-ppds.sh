#!/usr/bin/env bash
# Printer descriptions for the drivers that only come as entries in the Foomatic database.
# Needs foomatic-db-engine and libxml-libxml-perl.   foomatic-ppds.sh SOURCES WORK OUTPUT
set -euo pipefail
SRC=$(realpath "$1") W=$2 OUT=$3
F=$SRC/foomatic/db/source
rm -rf "$W"; mkdir -p "$W/db/source/printer" "$OUT"; W=$(realpath "$W") OUT=$(realpath "$OUT")
cp -r "$F/opt" "$F/driver" "$W/db/source/"; touch "$W/db/oldprinterids"
cp "$F"/printer/{Minolta-PagePro_1[2-4]?0W,KONICA_MINOLTA-PagePro_1[2-4]?0W,HP-DeskJet_{1000C,710C,712C,720C,722C,820C},Lexmark-2050}.xml "$W/db/source/printer/"
(cd "$SRC/ptouch" && perl foomaticalize --out="$W/pt" driver/*.xml printer/*.xml opt/*.xml)
for d in driver printer opt; do cp "$W/pt/$d"/*.xml "$W/db/source/$d/"; done
export FOOMATICDB=$W OUT
one() { foomatic-ppdfile -p "$1" -d "$2" > "$OUT/$1.ppd" 2> /dev/null || { rm "$OUT/$1.ppd"; echo "no description for $1 ($2)"; }; }
export -f one
cd "$W/db/source/printer"
for p in *.xml; do
  case $p in Brother-PT*) d=ptouch-pt ;; Brother-QL*) d=ptouch-ql ;; *PagePro*) d=min12xxw ;; HP-*) d=pnm2ppa ;; *) d=c2050 ;; esac
  echo "${p%.xml} $d"
done | xargs -P"$(nproc)" -L1 bash -c 'one "$0" "$1"'
