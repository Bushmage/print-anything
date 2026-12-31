/*
 * What the print system does around a driver, reduced to two questions.
 * Links to libcups (Apache-2.0). This file: GPL-2.0-or-later.
 *
 *   describe FILE.ppd             sizes, margins and options, as JSON
 *   header FILE.ppd k=v…          the raster page header those choices produce
 */
#include <cups/cups.h>
#include <cups/ppd.h>
#include <cups/raster.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

static void str(const char *s)
{
  putchar('"');
  for (; s && *s; s++) {
    if (*s == '"' || *s == '\\') { putchar('\\'); putchar(*s); }
    else if ((unsigned char)*s < 32) printf("\\u%04x", *s);
    else if ((unsigned char)*s > 126) putchar('?');
    else putchar(*s);
  }
  putchar('"');
}

static int first;
static void group(ppd_group_t *g)
{
  int i, k;
  for (i = 0; i < g->num_options; i++) {
    ppd_option_t *o = g->options + i;
    if (!strcmp(o->keyword, "PageRegion")) continue;
    if (!first) putchar(',');
    first = 0;
    str(o->keyword); printf(":{\"default\":"); str(o->defchoice); printf(",\"choices\":[");
    for (k = 0; k < o->num_choices; k++) { if (k) putchar(','); putchar('['); str(o->choices[k].choice); putchar(','); str(o->choices[k].text); putchar(']'); }
    printf("]}");
  }
  for (i = 0; i < g->num_subgroups; i++) group(g->subgroups + i);
}

static int preferred(cups_page_header2_t *h, int n) { (void)h; (void)n; return 0; }

static const char *attribute(ppd_file_t *ppd, const char *name)
{
  ppd_attr_t *a = ppdFindAttr(ppd, name, NULL);
  return a && a->value ? a->value : "";
}

int main(int argc, char **argv)
{
  ppd_file_t *ppd;
  int i, k;
  if (argc < 3 || !(ppd = ppdOpenFile(argv[2]))) { fputs("Cannot read the printer description\n", stderr); return 2; }
  ppdMarkDefaults(ppd);
  if (!strcmp(argv[1], "header")) {
    cups_option_t *options = NULL;
    cups_page_header2_t h;
    int n = 0;
    for (i = 3; i < argc; i++) {
      char *eq = strchr(argv[i], '=');
      if (!eq) continue;
      *eq = 0;
      n = cupsAddOption(argv[i], eq + 1, n, &options);
    }
    cupsMarkOptions(ppd, n, options);
    memset(&h, 0, sizeof h);
    if (cupsRasterInterpretPPD(&h, ppd, n, options, preferred)) { fprintf(stderr, "ERROR: %s\n", cupsRasterErrorString()); return 3; }
    fwrite(&h, sizeof h, 1, stdout);
    return 0;
  }
  printf("{\"nickname\":"); str(ppd->nickname);
  printf(",\"backSide\":"); str(attribute(ppd, "cupsBackSide"));
  printf(",\"flipDuplex\":%s", ppd->flip_duplex ? "true" : "false");
  printf(",\"evenDuplex\":%s", !strcasecmp(attribute(ppd, "cupsEvenDuplex"), "true") ? "true" : "false");
  printf(",\"color\":%s,\"sizes\":[", ppd->color_device ? "true" : "false");
  for (i = 0, k = 0; i < ppd->num_sizes; i++) {
    ppd_size_t *s = ppd->sizes + i;
    if (s->width <= 0 || s->length <= 0) continue;
    printf("%s[", k++ ? "," : ""); str(s->name);
    printf(",%.2f,%.2f,%.2f,%.2f,%.2f,%.2f]", s->width, s->length, s->left, s->length - s->top, s->width - s->right, s->bottom);
  }
  printf("],\"filters\":[");
  for (i = 0; i < ppd->num_filters; i++) { if (i) putchar(','); str(ppd->filters[i]); }
  printf("],\"options\":{");
  first = 1;
  for (i = 0; i < ppd->num_groups; i++) group(ppd->groups + i);
  puts("}}");
  return 0;
}
