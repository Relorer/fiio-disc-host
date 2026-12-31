#ifndef FIO_DISC_HOST_TRANSFER_STATS_H
#define FIO_DISC_HOST_TRANSFER_STATS_H

#include <stdint.h>

/* Byte counters shared between the server threads and the UI thread.
 * "download" means data flowing from the player to a remote device
 * (HTTP GET); "upload" means data written to the player
 * (HTTP PUT). Counters only ever grow; the UI derives the
 * current speed from the difference between two samples. */

/* HTTP tracks foreground activity once per request. Background responses
 * count towards throughput without extending the Wi-Fi awake interval. */
void transfer_stats_count_download(uint64_t bytes);
void transfer_stats_add_download(uint64_t bytes);
void transfer_stats_add_upload(uint64_t bytes);

uint64_t transfer_stats_download_total(void);
uint64_t transfer_stats_upload_total(void);

/* Up to eight workers on each of the HTTP and HTTPS listeners. */
/* HTTP and HTTPS each track up to eight HTTP clients and eight WebSockets. */
#define TRANSFER_CLIENTS 32
typedef struct {
    char ip[16];
    uint64_t size, received;
} transfer_client;

void transfer_connected(int fd, const char *ip);
void transfer_disconnected(int fd);
void transfer_progress(int fd, uint64_t received, uint64_t size);
int transfer_snapshot(transfer_client out[TRANSFER_CLIENTS]);

#endif