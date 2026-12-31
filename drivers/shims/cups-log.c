/* The one function the Kodak driver takes from libcupsfilters besides color handling. */
#include <stdarg.h>
#include <stdio.h>
void cfCUPSLogFunc(void *data, int level, const char *message, ...) { va_list a; (void)data; (void)level; va_start(a, message); vfprintf(stderr, message, a); va_end(a); fputc('\n', stderr); }
