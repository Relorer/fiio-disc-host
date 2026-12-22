#ifndef FIO_DISC_TRANSMITTER_TRANSMITTER_STATS_H
#define FIO_DISC_TRANSMITTER_TRANSMITTER_STATS_H

#include <stdint.h>

/* Byte counters shared between the server threads and the UI thread.
 * "download" means data flowing from the player to a remote device
 * (HTTP GET / FTP RETR); "upload" means data written to the player
 * (HTTP PUT / FTP STOR). Counters only ever grow; the UI derives the
 * current speed from the difference between two samples. */

void transfer_stats_add_download(uint64_t bytes);
void transfer_stats_add_upload(uint64_t bytes);

uint64_t transfer_stats_download_total(void);
uint64_t transfer_stats_upload_total(void);

#endif