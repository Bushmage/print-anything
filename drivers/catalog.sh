#!/usr/bin/env bash
# Makes the printer descriptions and the catalog that matches a printer to its driver.
# Needs ppdc, foomatic-db-engine, libxml-libxml-perl, python3, node.   catalog.sh SOURCES WORK
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$(realpath "$1") WORK=$(realpath "$2") PPD=$WORK/ppd DATA=$HERE/../src/core/drivers/data
rm -rf "$PPD"; mkdir -p "$PPD/splix" "$DATA" "$WORK/drv"
INC=(-I /usr/share/cups/ppdc -I "$SRC/cups/ppdc")
make() { ppdc "${INC[@]}" -d "$PPD/$1" "$2" > "$WORK/log/ppdc-$1-$(basename "$2")" 2>&1 & }
sed 's/@[A-Za-z_]*@//g' "$SRC"/hplip/prnt/drv/hpcups.drv.in > "$WORK/drv/hp.drv"; make hp "$WORK/drv/hp.drv"
sed 's/@[A-Za-z_]*@/6/g' "$SRC/brlaser/brlaser.drv.in" > "$WORK/drv/br.drv"; make brlaser "$WORK/drv/br.drv"
make cups "$SRC/cups/ppdc/sample.drv"
(cd "$SRC/carps" && ppdc -I /usr/share/cups/ppdc -d "$PPD/carps" carps.drv > "$WORK/log/ppdc-carps" 2>&1) &
(cd "$SRC/capt/src" && ppdc -I /usr/share/cups/ppdc -d "$PPD/capt" canon-lbp.drv > "$WORK/log/ppdc-capt" 2>&1) &
for f in "$SRC"/kodak/src/*.drv; do make kodak "$f"; done
X=$SRC/splix/ppd; echo 'Version "2.0.1"' > "$X/version.defs"
for m in samsung xerox dell lexmark toshiba hp; do # splix spells its includes its own way
  python3 -I - "$X/$m.drv.in" "$X/$m.drv" <<'PY'
import re, sys, os
def read(p):
    out = []
    for line in open(p, encoding='utf-8', errors='replace'):
        m = re.match(r'\s*#import\s+["<]([^">]+)', line)
        out.append(read(os.path.join(os.path.dirname(p), m[1])) if m else line)
    return ''.join(out)
open(sys.argv[2], 'w').write(re.sub(r'@[A-Z_]*@', '', read(sys.argv[1]).replace('#CMSPATH#', '')))
PY
  ppdc "${INC[@]}" -I "$X" -d "$PPD/splix/$m" "$X/$m.drv" > "$WORK/log/ppdc-splix-$m" 2>&1 &
done
"$HERE/foomatic-ppds.sh" "$SRC" "$WORK/fdb" "$PPD/foomatic" 2> "$WORK/log/foomatic" &
python3 "$HERE/foo-table.py" "$SRC/foo2zjs" "$WORK/foo.json" 2> "$WORK/log/foo-table" &
wait
mkdir -p "$PPD"/{dymo,escpr,kpsl,m2300w,foo,sag}
cp "$SRC"/dymo/ppd/*.ppd "$PPD/dymo/"; cp "$SRC"/escpr/ppd/*.ppd "$PPD/escpr/"; cp "$SRC"/kpsl/*.ppd "$PPD/kpsl/"; cp "$SRC"/m2300w/ppd/*.ppd "$PPD/m2300w/"; cp "$SRC"/sag/ppd/*.ppd "$PPD/sag/"; cp "$SRC"/foo2zjs/PPD/*.ppd "$PPD/foo/"
node "$HERE/pack-data.mjs" "$SRC/gutenprint/src/xml" "$DATA/gutenprint.json.br" .xml
node "$HERE/gutenprint-list.mjs" "$WORK/gutenprint-list.json"
python3 -I "$HERE/catalog.py" "$SRC" "$WORK" && node "$HERE/pack-json.mjs" "$WORK/data" "$DATA"
