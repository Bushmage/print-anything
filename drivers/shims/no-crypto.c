/* The drivers never hash anything, so libcups is built without a crypto library. */
#include <sys/types.h>
ssize_t cupsHashData(const char *a, const void *d, size_t n, unsigned char *h, size_t s) { (void)a; (void)d; (void)n; (void)h; (void)s; return -1; }
const char *cupsHashString(const unsigned char *h, size_t n, char *b, size_t s) { (void)h; (void)n; if (s) *b = 0; return b; }
