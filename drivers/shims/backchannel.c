/* Printers that answer back: replies arrive on descriptor 3. GPL-3.0-or-later. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>
#include <cups/sidechannel.h>

ssize_t cupsBackChannelRead(char *buffer, size_t bytes, double timeout)
{
  (void)timeout;
  fflush(stdout);
  ssize_t n = read(3, buffer, bytes);
  return n > 0 ? n : -1; /* 0 means the printer stayed silent */
}

cups_sc_status_t cupsSideChannelDoRequest(cups_sc_command_t c, char *data, int *len, double timeout)
{
  (void)timeout;
  if (c == CUPS_SC_CMD_DRAIN_OUTPUT) { *len = 0; return CUPS_SC_STATUS_OK; } /* everything is flushed before each read */
  const char *id = getenv("PRINTER_ID"); /* the IEEE 1284 device ID */
  if (c == CUPS_SC_CMD_GET_DEVICE_ID && id) {
    int n = (int)strlen(id);
    if (n > *len) n = *len;
    memcpy(data, id, n);
    *len = n;
    return CUPS_SC_STATUS_OK;
  }
  *len = 0;
  return CUPS_SC_STATUS_NOT_IMPLEMENTED;
}
