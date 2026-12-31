#!/usr/bin/env bash
# Builds the open-source printer drivers in ../src/core/drivers/wasm.
# Needs: bash, curl, git, xz, python3, node, cmake, dpkg-source, and ppdc (Debian package "cups-ppdc").
#   drivers/build.sh [work folder]
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=$(mkdir -p "${1:-$HERE/work}" && cd "${1:-$HERE/work}" && pwd)
SRC=$WORK/src OBJ=$WORK/obj OUT=$WORK/out LOG=$WORK/log
mkdir -p "$SRC" "$OBJ" "$OUT" "$LOG"
JOBS=$(nproc)

EMSDK_VERSION=7.0.5
if [ ! -d "$WORK/emsdk" ]; then
  git clone -q --depth 1 https://github.com/emscripten-core/emsdk.git "$WORK/emsdk"
  (cd "$WORK/emsdk" && ./emsdk install $EMSDK_VERSION && ./emsdk activate $EMSDK_VERSION) > "$LOG/emsdk" 2>&1
fi
# shellcheck disable=SC1091
source "$WORK/emsdk/emsdk_env.sh" > /dev/null 2>&1

# ——— Sources, at fixed versions ———
"$HERE/fetch.sh" "$SRC"
CUPS=$SRC/cups GP=$SRC/gutenprint HP=$SRC/hplip FOO=$SRC/foo2zjs JBIG=$SRC/jbigkit/libjbig

# libcups passes two-argument functions where three are declared. Processors shrug at that; WebAssembly
# stops. No function used here reads the extra argument, so drop it.
sed -i -E '/^typedef .*\(\*cups_(array_func|ahash_func|acopy_func|afree_func)_t\)/s/, void \*data\)/)/' "$CUPS/cups/array.h"
sed -i -E '/a->(compare|hashfunc|copyfunc|freefunc)\)/s/, a->data\)/)/' "$CUPS/cups/array.c"
perl -0pi -e 's/(a->elements\[current - 1\]),\s+a->data\)/$1)/g' "$CUPS/cups/array.c"

# ——— Libraries ———
[ -f "$CUPS/config.h" ] || (cd "$CUPS" && emconfigure ./configure --host=wasm32-unknown-linux --with-tls=no --disable-gssapi --disable-shared --disable-dbus --disable-libusb --disable-pam --with-dnssd=no --with-components=libcups) > "$LOG/cups" 2>&1
sed -i 's/^#define HAVE_GNUTLS.*//;s/^#define HAVE_TLS.*//' "$CUPS/config.h"
[ -f "$GP/config.status" ] || (cd "$GP" && CFLAGS="-O2 -w" emconfigure ./configure --host=wasm32-unknown-linux --without-cups --without-gimp2 --disable-shared --enable-static --with-modules=static --disable-nls --disable-libgutenprintui2 --disable-escputil --disable-samples --disable-test --disable-testpattern --without-doc --disable-rpath) > "$LOG/gutenprint" 2>&1 &
[ -f "$OBJ/tiff/Makefile" ] || emcmake cmake -S "$SRC/tiff" -B "$OBJ/tiff" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -Dcxx=OFF -Dtiff-tools=OFF -Dtiff-tests=OFF -Dtiff-contrib=OFF -Dtiff-docs=OFF -Dzlib=OFF -Dlibdeflate=OFF -Djpeg=OFF -Dold-jpeg=OFF -Djbig=OFF -Dlerc=OFF -Dlzma=OFF -Dzstd=OFF -Dwebp=OFF > "$LOG/tiff" 2>&1 &
wait
CC=(emcc -O2 -w -D_GNU_SOURCE "-I$CUPS")
if [ ! -f "$OBJ/libcups.a" ]; then
  mkdir -p "$OBJ/cups"
  (cd "$CUPS/cups" && ls ./*.c | grep -vE '^\./(test|tls|fuzz|hash|raster-testpage|rasterbench|backchannel|sidechannel)' | xargs -P"$JOBS" -I{} emcc -Oz -w -D_GNU_SOURCE -I.. -I. -c {} -o "$OBJ/cups/{}.o")
  emar rcs "$OBJ/libcups.a" "$OBJ"/cups/*.o
fi
for f in no-crypto backchannel cups-log; do "${CC[@]}" -c "$HERE/shims/$f.c" -o "$OBJ/cups/$f.o"; done
emar rs "$OBJ/libcups.a" "$OBJ"/cups/{no-crypto,backchannel,cups-log}.o
(cd "$GP/src/main" && emmake make -j"$JOBS") >> "$LOG/gutenprint" 2>&1
cmake --build "$OBJ/tiff" -j"$JOBS" >> "$LOG/tiff" 2>&1

# ——— Programs ———
LINK=(-O2 -sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=node,worker -sALLOW_MEMORY_GROWTH -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=32MB -sSTACK_SIZE=2MB -sINVOKE_RUN=0 -sEXIT_RUNTIME=1
  -sFORCE_FILESYSTEM -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV -sINCOMING_MODULE_JS_API=preRun,wasmBinary,thisProgram,print,printErr,onAbort -sDEFAULT_TO_CXX)
program() { # name, sources and flags…; C and C++ may be mixed
  local name=$1; shift
  if "${CC[@]}" "$@" "$OBJ/libcups.a" "${LINK[@]}" -o "$OUT/$name.mjs" > "$LOG/$name" 2>&1; then echo "built $name"
  else echo "FAILED $name"; grep -E 'error|undefined' "$LOG/$name" | head -8 | cut -c1-240; return 1; fi
}
later() { while [ "$(jobs -rp | wc -l)" -ge "$JOBS" ]; do wait -n || FAILED=1; done; program "$@" & }
FAILED=0
W=("${ONLY:-}")
want() { [ -z "${W[0]}" ] || [[ " ${W[0]} " == *" $1 "* ]]; }

want ppd && later ppd "$HERE/shims/ppd-main.c"
want gutenprint && later gutenprint "$HERE/shims/gutenprint-main.c" "-I$GP/include" "$GP/src/main/.libs/libgutenprint.a"
if want hpcups; then
  mkdir -p "$OBJ/hp"
  for f in "$HP/prnt/hpcups/jccolor.c" "$HP/prnt/hpcups/jdatadbf.c" "$JBIG/jbig.c" "$JBIG/jbig_ar.c"; do "${CC[@]}" "-I$HP/prnt/hpcups" -sUSE_LIBJPEG -c "$f" -o "$OBJ/hp/$(basename "$f").o"; done
  later hpcups -include "$HERE/shims/fix.h" -std=c++14 -DDISABLE_IMAGEPROCESSOR "$HP"/prnt/hpcups/*.cpp "$HERE/shims/hpcups-plugin.cpp" "-I$JBIG" "-I$HP" "-I$HP/prnt/hpcups" "-I$HP/common" "-I$HP/io/hpmud" -sUSE_LIBJPEG -sUSE_ZLIB "$OBJ"/hp/*.o
fi
for x in foo2zjs foo2hp foo2xqx foo2lava foo2qpdl foo2slx foo2hiperc foo2oak foo2hbpl2 foo2ddst; do want $x && later $x "$FOO/$x.c" "$FOO/jbig.c" "$FOO/jbig_ar.c"; done
S=$SRC/splix
[ ! -d "$S" ] || sed -i "s/define PPDVERSION .*/define PPDVERSION $(sed -n 's/^Version *//p' "$S/ppd/version.defs")/" "$S/include/version.h"
want splix && later splix "$S"/src/{algo0x0d,algo0x0e,algo0x11,algo0x13,algo0x15,algorithm,band,bandplane,cache,colors,compress,core,document,page,ppdfile,printer,qpdl,rastertoqpdl,rendering,request,semaphore}.cpp "$JBIG"/{jbig85,jbig_ar}.c "-I$S/include" "-I$JBIG" -DDISABLE_THREADS -DCACHESIZE=30
B=$SRC/brlaser
want brlaser && { mkdir -p "$OBJ/br"; printf '#define PACKAGE "brlaser"\n#define VERSION "6.2.8"\n' > "$OBJ/br/config.h"; later brlaser "$B"/src/{debug,job,line,main}.cc "-I$OBJ/br" '-DPACKAGE="brlaser"' '-DVERSION="6.2.8"' -std=c++17; }
Y=$SRC/dymo/src
Y0=("$Y"/common/{CupsPrintEnvironment,DummyLanguageMonitor,ErrorDiffusionHalftoning,Halftoning,NonLinearLaplacianHalftoning}.cpp -include "$HERE/shims/fix.h" -std=c++14 "-I$Y/common")
want dymolw && later dymolw "${Y0[@]}" "$Y"/lw/{CupsFilterLabelWriter,LabelWriterDriver,LabelWriterLanguageMonitor,raster2dymolw}.cpp "-I$Y/lw"
want dymolm && later dymolm "${Y0[@]}" "$Y"/lm/{CupsFilterLabelManager,LabelManagerDriver,LabelManagerLanguageMonitor,raster2dymolm}.cpp "-I$Y/lm"
want rastertoepson && later rastertoepson "$CUPS/filter/rastertoepson.c" "-I$CUPS/cups"
want rastertolabel && later rastertolabel "$CUPS/filter/rastertolabel.c" "-I$CUPS/cups"
want ptouch && later ptouch "$SRC/ptouch/rastertoptch.c"
M=$SRC/min12xxw
want min12xxw && later min12xxw "$M/min12xxw.c" '-DPACKAGE_VERSION="0.0.9"' '-DPACKAGE_STRING="min12xxw"' '-DPACKAGE="min12xxw"' '-DVERSION="0.0.9"' -DHAVE_{STDINT_H,INTTYPES_H,UNISTD_H,STDLIB_H,STRING_H,GETOPT_H,GETLINE,GETOPT_LONG}
want m2300w && later m2300w "$SRC/m2300w/src/m2300w.c"
want m2400w && later m2400w "$SRC/m2300w/src/m2400w.c"
E0=$SRC/escpr
if want escpr; then # as in Epson's own Makefiles, only the library sees these switches
  mkdir -p "$OBJ/escpr"
  for f in "$E0"/lib/*.c; do "${CC[@]}" "-I$E0/lib" -fcommon -DEPS_FILTER -DGCOMSW_{ASYNCJOB_SUPPORT,CMD_ESCPAGE,EF_MAINTE,EL_CDLABEL,PRT_USE_LPR,PRT_USE_RAW,PRT_USE_USB,RAWFILE_SUPPORT} -c "$f" -o "$OBJ/escpr/$(basename "$f").o"; done
  later escpr "$E0"/src/{filter,debug,err,linux_cmn,mem,str,xfifo}.c "$OBJ"/escpr/*.o "-I$E0/lib" "-I$E0" "-I$E0/src" '-DPACKAGE_STRING="escpr"' -DHAVE_STDINT_H -fcommon
fi
K=$SRC/kodak/src
F=$SRC/libcupsfilters/cupsfilters
if want c2esp || want c2espC; then # libppd is libcups' own PPD code under another roof; use the one we have
  mkdir -p "$OBJ/kodak/ppd"; echo > "$OBJ/kodak/config.h"; touch "$SRC/kodak/config.h"
  printf '#include <cups/ppd.h>\n#include <cupsfilters/driver.h>\ncf_cmyk_t *ppdCMYKLoad(ppd_file_t *, const char *, const char *, const char *, cf_logfunc_t, void *);\ncf_lut_t *ppdLutLoad(ppd_file_t *, const char *, const char *, const char *, const char *, cf_logfunc_t, void *);\n' > "$OBJ/kodak/ppd/ppd.h"
fi
want c2esp && later c2esp "$K/c2esp.c" "$K/c2espcommon.c" "$F"/{cmyk,dither,lut,srgb}.c "$SRC/libppd/ppd/ppd-load-profile.c" "$JBIG"/{jbig85,jbig_ar}.c "-I$JBIG" -DHAVE_CUPSFILTERS_DRIVER_H=1 "-I$OBJ/kodak" "-I$SRC/libcupsfilters"
want c2espC && later c2espC "$K/c2espC.c" "$K/c2espcommon.c" "$F"/{cmyk,dither,lut,srgb}.c "$SRC/libppd/ppd/ppd-load-profile.c" -DHAVE_CUPSFILTERS_DRIVER_H=1 "-I$OBJ/kodak" "-I$SRC/libcupsfilters" -sUSE_ZLIB
want carps && later carps "$SRC/carps/rastertocarps.c" "-I$SRC/tiff/libtiff" "-I$OBJ/tiff/libtiff" "$OBJ/tiff/libtiff/libtiff.a"
C=$SRC/capt/src
want capt && later capt "$C"/{rastertocapt,prn_lbp2900,capt-command,capt-status,generic-ops,hiscoa-common,hiscoa-compress,paper,printer}.c
R=$SRC/kpsl/src
want kpsl && later kpsl "$R"/{rastertokpsl,halfton,main}.c "$R/libjbig/jbig.c" "$R/libjbig/jbig_ar.c" "$R/unicode/ConvertUTF.c" "-I$R" -Dsigset=signal
A=$SRC/ppa
[ -f "$A/hash_ink.c" ] || { cc -O2 -w -o "$OBJ/make_hash_ink" "$A/make_hash_ink.c" "-I$A" && { "$OBJ/make_hash_ink" 4 3; "$OBJ/make_hash_ink" 1 5; } > "$A/hash_ink.c"; }
want c2050 && later c2050 -std=gnu89 -Wno-implicit-int "$SRC/c2050/c2050.c"
want pnm2ppa && later pnm2ppa "$A"/{pnm2ppa,gamma,image,dither,ppa,cutswath,hash_ink,debug,syslog}.c -DLANG_EN '-DVERSION="1.13"' '-DPACKAGE="pnm2ppa"' '-DSYSCONFDIR="/etc"' "-I$A"
while [ "$(jobs -rp | wc -l)" -gt 0 ]; do wait -n || FAILED=1; done
[ $FAILED = 0 ] || exit 1

node "$HERE/pack.mjs" "$OUT" "$HERE/../src/core/drivers/wasm" ${ONLY:-}
[ -n "${ONLY:-}" ] || "$HERE/catalog.sh" "$SRC" "$WORK"
