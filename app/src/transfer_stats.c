#include "transfer_stats.h"

#include "power_manager.h"

#include <pthread.h>
#include <stdio.h>

/* Byte counters shared between the server threads and the UI thread.
 * "download" means data flowing from the player to a remote device
 * (HTTP GET); "upload" means data written to the player
 * (HTTP PUT). Counters only ever grow; the UI derives the
 * current speed from the difference between two samples.
 *
 * A plain mutex guards the counters instead of 64-bit atomic builtins:
 * the MIPS o32 target has no inline 64-bit atomics, and the update rate
 * (once per 32 KiB transfer chunk) makes locking negligible. */

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static uint64_t download_bytes;
static uint64_t upload_bytes;

void transfer_stats_count_download(uint64_t bytes)
{
    pthread_mutex_lock(&lock);
    download_bytes += bytes;
    pthread_mutex_unlock(&lock);
}

void transfer_stats_add_download(uint64_t bytes)
{
    transfer_stats_count_download(bytes);
    power_manager_notify_transfer();
}

void transfer_stats_add_upload(uint64_t bytes)
{
    pthread_mutex_lock(&lock);
    upload_bytes += bytes;
    pthread_mutex_unlock(&lock);
    power_manager_notify_transfer();
}

uint64_t transfer_stats_download_total(void)
{
    pthread_mutex_lock(&lock);
    uint64_t value = download_bytes;
    pthread_mutex_unlock(&lock);
    return value;
}

uint64_t transfer_stats_upload_total(void)
{
    pthread_mutex_lock(&lock);
    uint64_t value = upload_bytes;
    pthread_mutex_unlock(&lock);
    return value;
}
static struct {
    int fd;
    transfer_client client;
} workers[TRANSFER_CLIENTS];

void transfer_connected(int fd, const char *ip)
{
    pthread_mutex_lock(&lock);
    for (int i = 0; i < TRANSFER_CLIENTS; ++i) {
        if (workers[i].client.ip[0]) continue;
        workers[i].fd = fd;
        snprintf(workers[i].client.ip, sizeof(workers[i].client.ip), "%s", ip);
        break;
    }
    pthread_mutex_unlock(&lock);
}

void transfer_disconnected(int fd)
{
    pthread_mutex_lock(&lock);
    for (int i = 0; i < TRANSFER_CLIENTS; ++i)
        if (workers[i].fd == fd)
            workers[i].client = (transfer_client){0};
    pthread_mutex_unlock(&lock);
}

void transfer_progress(int fd, uint64_t received, uint64_t size)
{
    pthread_mutex_lock(&lock);
    for (int i = 0; i < TRANSFER_CLIENTS; ++i) {
        if (!workers[i].client.ip[0] || workers[i].fd != fd) continue;
        workers[i].client.received = received;
        workers[i].client.size = size;
        break;
    }
    pthread_mutex_unlock(&lock);
}

int transfer_snapshot(transfer_client out[TRANSFER_CLIENTS])
{
    int count = 0;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < TRANSFER_CLIENTS; ++i)
        if (workers[i].client.ip[0])
            out[count++] = workers[i].client;
    pthread_mutex_unlock(&lock);
    return count;
}
