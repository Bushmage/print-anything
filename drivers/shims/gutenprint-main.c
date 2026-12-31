/*
 * PrintAnything's front end to Gutenprint. GPL-2.0-or-later, like Gutenprint itself.
 *
 *   list                       every printer, as JSON
 *   describe DRIVER            sizes, margins and options, as JSON
 *   print DRIVER W H C k=v…    reads pages from stdin: a 1 byte, then W*H*C
 *                              bytes covering the printable area of the sheet
 */
#include <gutenprint/gutenprint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int width, height, channels, next_row;
static unsigned char *spare;

static void out(void *f, const char *buf, size_t n) { fwrite(buf, 1, n, (FILE *)f); }

static int fill(unsigned char *to, size_t want)
{
  size_t got = 0;
  while (got < want) {
    ssize_t n = read(0, to + got, want - got);
    if (n <= 0) return 0;
    got += n;
  }
  return 1;
}

static void img_init(stp_image_t *i) { (void)i; }
static void img_reset(stp_image_t *i) { (void)i; }
static int img_width(stp_image_t *i) { (void)i; return width; }
static int img_height(stp_image_t *i) { (void)i; return height; }
static const char *img_app(stp_image_t *i) { (void)i; return "PrintAnything"; }
static void img_conclude(stp_image_t *i) { (void)i; }
static stp_image_status_t img_row(stp_image_t *i, unsigned char *data, size_t limit, int row)
{
  size_t n = (size_t)width * channels;
  (void)i;
  if (n > limit) return STP_IMAGE_STATUS_ABORT;
  while (next_row <= row && next_row < height) { /* the driver may skip rows */
    if (!fill(spare, n)) return STP_IMAGE_STATUS_ABORT;
    next_row++;
  }
  memcpy(data, spare, n);
  return STP_IMAGE_STATUS_OK;
}
static stp_image_t image = { img_init, img_reset, img_width, img_height, img_row, img_app, img_conclude, NULL };

static void str(const char *s)
{
  putchar('"');
  for (; s && *s; s++) {
    if (*s == '"' || *s == '\\') { putchar('\\'); putchar(*s); }
    else if ((unsigned char)*s < 32) printf("\\u%04x", *s);
    else putchar(*s);
  }
  putchar('"');
}

static int list(void)
{
  int i, first = 1;
  putchar('[');
  for (i = 0; i < stp_printer_model_count(); i++) {
    const stp_printer_t *p = stp_get_printer_by_index(i);
    if (!p) continue;
    if (!first) puts(",");
    first = 0;
    putchar('['); str(stp_printer_get_driver(p)); putchar(','); str(stp_printer_get_long_name(p)); putchar(',');
    str(stp_printer_get_family(p)); putchar(','); str(stp_printer_get_device_id(p)); putchar(']');
  }
  puts("]");
  return 0;
}

static int describe(stp_vars_t *v)
{
  static const char *names[] = { "PrintingMode", "Resolution", "Quality", "MediaType", "InputSlot", "InkType", "Duplex", NULL };
  stp_parameter_t d;
  int i, k;
  printf("{\"sizes\":[");
  stp_describe_parameter(v, "PageSize", &d);
  char *normal = d.deflt.str ? strdup(d.deflt.str) : NULL;
  for (i = 0, k = 0; d.bounds.str && i < (int)stp_string_list_count(d.bounds.str); i++) {
    const char *name = stp_string_list_param(d.bounds.str, i)->name;
    const stp_papersize_t *size = stp_describe_papersize(v, name);
    stp_dimension_t w, h, l, r, b, t;
    if (!size || size->width <= 0) continue;
    stp_vars_t *c = stp_vars_create_copy(v);
    stp_set_string_parameter(c, "PageSize", name);
    stp_get_media_size(c, &w, &h);
    stp_get_imageable_area(c, &l, &r, &b, &t);
    if (w > 0 && h > 0) {
      printf("%s[", k++ ? "," : ""); str(name);
      printf(",%.2f,%.2f,%.2f,%.2f,%.2f,%.2f]", (double)w, (double)h, (double)l, (double)t, (double)(w - r), (double)(h - b));
    }
    stp_vars_destroy(c);
  }
  stp_parameter_description_destroy(&d);
  printf("],\"PageSize\":"); str(normal);
  for (k = 0; names[k]; k++) {
    stp_describe_parameter(v, names[k], &d);
    if (d.p_type == STP_PARAMETER_TYPE_STRING_LIST && d.is_active && d.bounds.str) {
      printf(",\"%s\":{\"default\":", names[k]); str(d.deflt.str); printf(",\"choices\":[");
      for (i = 0; i < (int)stp_string_list_count(d.bounds.str); i++) {
        const char *name = stp_string_list_param(d.bounds.str, i)->name;
        if (i) putchar(',');
        putchar('['); str(name);
        if (!strcmp(names[k], "Resolution") || !strcmp(names[k], "Quality")) {
          stp_resolution_t x = 0, y = 0;
          stp_vars_t *c = stp_vars_create_copy(v);
          stp_set_string_parameter(c, names[k], name);
          stp_describe_resolution(c, &x, &y);
          printf(",%d,%d", (int)x, (int)y);
          stp_vars_destroy(c);
        }
        putchar(']');
      }
      printf("]}");
    }
    stp_parameter_description_destroy(&d);
  }
  puts("}");
  return 0;
}

int main(int argc, char **argv)
{
  const stp_printer_t *printer;
  stp_vars_t *base, *v = NULL;
  unsigned char more;
  int page = 0, i;

  stp_set_global_errfunc(out); stp_set_global_errdata(stderr);
  stp_set_global_dbgfunc(out); stp_set_global_dbgdata(stderr);
  stp_init();
  if (argc < 2) return 2;
  if (!strcmp(argv[1], "list")) return list();
  if (argc < 3 || !(printer = stp_get_printer_by_driver(argv[2]))) { fputs("Unknown printer\n", stderr); return 3; }
  base = stp_vars_create();
  stp_set_outfunc(base, out); stp_set_outdata(base, stdout);
  stp_set_errfunc(base, out); stp_set_errdata(base, stderr);
  stp_set_printer_defaults(base, printer);
  if (!strcmp(argv[1], "describe")) return describe(base);

  if (argc < 6) return 2;
  width = atoi(argv[3]); height = atoi(argv[4]); channels = atoi(argv[5]);
  if (width < 1 || height < 1 || (channels != 1 && channels != 3) || !(spare = malloc((size_t)width * channels))) return 2;
  for (i = 6; i < argc; i++) {
    char *eq = strchr(argv[i], '=');
    if (!eq) continue;
    *eq = 0;
    stp_set_string_parameter(base, argv[i], eq + 1);
  }
  stp_set_string_parameter(base, "InputImageType", channels == 3 ? "RGB" : "Whitescale");
  stp_set_string_parameter(base, "ChannelBitDepth", "8");
  stp_set_string_parameter(base, "JobMode", "Job");
  stp_set_float_parameter(base, "AppGamma", 1.0);

  while (fill(&more, 1) && more == 1) {
    stp_dimension_t l, r, b, t;
    if (v) stp_vars_destroy(v);
    v = stp_vars_create_copy(base);
    stp_get_imageable_area(v, &l, &r, &b, &t);
    stp_set_left(v, l); stp_set_top(v, t); stp_set_width(v, r - l); stp_set_height(v, b - t);
    stp_merge_printvars(v, stp_printer_get_defaults(printer));
    stp_set_int_parameter(v, "PageNumber", page);
    next_row = 0;
    if (page == 0) stp_start_job(v, &image);
    if (!stp_print(v, &image)) { fputs("The driver refused these settings\n", stderr); return 4; }
    while (next_row < height) { if (!fill(spare, (size_t)width * channels)) return 5; next_row++; }
    page++;
  }
  if (v) stp_end_job(v, &image);
  fflush(stdout);
  return page ? 0 : 5;
}
