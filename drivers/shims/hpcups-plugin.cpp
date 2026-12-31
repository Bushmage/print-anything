// HPLIP loads a closed library ("lj.so") for host-based LaserJets. All the printing
// code asks of it is standard JBIG1 compression, so JBIG-KIT stands in for it here.
// GPL-2.0-or-later.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <unistd.h>
#include "hpjbig_wrapper.h"
#include "utils.h"
extern "C" {
#include "jbig.h"

struct Sink { unsigned char *to; size_t used, room; };
static void put(unsigned char *data, size_t n, void *ctx) {
  Sink *s = (Sink *)ctx;
  if (s->used + n > s->room) { fprintf(stderr, "ERROR: band too large\n"); exit(6); }
  memcpy(s->to + s->used, data, n);
  s->used += n;
}

static int hp_init_lib(int) { return 1; }

static int hp_encode_bits_to_jbig(int width, int height, unsigned char **bits, HPLJZjcBuff *out, HPLJZjsJbgEncSt *se) {
  // The same settings foo2zjs sends to these printers.
  const int order = JBG_ILEAVE | JBG_SMID, options = JBG_DELAY_AT | JBG_LRLTWO | JBG_TPDON | JBG_TPBON | JBG_DPON;
  struct jbg_enc_state s;
  // The caller's buffer is as big as the uncompressed band; noise can come out a little larger.
  size_t room = (size_t)width / 8 * height;
  unsigned char *work = (unsigned char *)malloc(room * 2 + 4096);
  Sink sink = { work, 0, room * 2 + 4096 };
  jbg_enc_init(&s, width, height, 1, bits, put, &sink);
  jbg_enc_options(&s, order, options, 128, 16, 0);
  jbg_enc_out(&s);
  jbg_enc_free(&s);
  if (sink.used + sizeof *se > room) { fprintf(stderr, "ERROR: band too large\n"); exit(6); }
  memcpy(out->pszCompressedData, work, sink.used);
  free(work);
  out->dwTotalSize = sink.used;
  memset(se, 0, sizeof *se);
  se->xd = width; se->yd = height; se->l0 = 128; se->mx = 16; se->planes = 1; se->order = order; se->options = options;
  return 0;
}

void *load_plugin_library(enum UTILS_PLUGIN_LIBRARY_TYPE, const char *name) { return strcmp(name, PRNT_PLUGIN_LJ) ? NULL : (void *)1; }
void *load_library(const char *) { return NULL; }
void unload_library(void *) {}
void *get_library_symbol(void *, const char *symbol) {
  if (!strcmp(symbol, "hp_encode_bits_to_jbig")) return (void *)hp_encode_bits_to_jbig;
  if (!strcmp(symbol, "hp_init_lib")) return (void *)hp_init_lib;
  return NULL;
}
int getHPLogLevel() { return 0; }
unsigned char IsChromeOs(void) { return 0; }
int createTempFile(char *name, FILE **file) {
  if (!strstr(name, "XXXXXX")) strcat(name, "_XXXXXX");
  int fd = mkstemp(name);
  if (fd >= 0) *file = fdopen(fd, "w+");
  return fd < 0 ? 0 : fd;
}
}
