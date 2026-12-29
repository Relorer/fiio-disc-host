#ifndef FIIO_HOST_PODCAST_DL_H
#define FIIO_HOST_PODCAST_DL_H

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#define MAX_PODCAST_JOBS 16

typedef enum {
    PDL_QUEUED = 0,
    PDL_DOWNLOADING,
    PDL_DONE,
    PDL_ERROR,
} pdl_state_t;

typedef struct {
    unsigned id;
    pdl_state_t state;
    char title[256], file[4096], error[128], cover[1024];
    unsigned long long downloaded, total;
} podcast_job;
/* Copies jobs under the queue lock and returns the number of entries copied. */
int podcast_dl_snapshot(podcast_job jobs[MAX_PODCAST_JOBS]);

/* The feed only needs the enclosure URL and progress, once per refresh. */
typedef struct {
    char url[2048];
    pdl_state_t state;
    int percent;
} podcast_progress;
int podcast_dl_progress(podcast_progress jobs[MAX_PODCAST_JOBS]);

/* Like podcast_dl_proxy, with optional cancellation during the transfer. */
int podcast_fetch(const char *root, const char *url, char **out_body, size_t *out_len,
                  int (*cancel)(void));

/* Returns JSON: {"installed":bool,"hasLibrary":bool,"mediaFolder":"/Podcasts"}. */
void podcast_dl_detect_json(const char *root, char *out, size_t out_size);

/* Queues a background episode download to <root>/<dest_rel> (using .part + rename).
 * cover_url is retained with the job metadata.
 * Returns HTTP status code (200/202/400/403/501) and writes a JSON response body. */
int podcast_dl_enqueue(const char *root, const char *url, const char *dest_rel, const char *title,
                       const char *cover_url, char *out, size_t out_size);

/* Writes a JSON object with the array of active and recent jobs. */
void podcast_dl_list_json(char *out, size_t out_size);

/* Proxies an http(s) RSS/XML feed up to 4 MiB (CORS bypass for the browser).
 * Caller must free(*out_body) on HTTP 200. */
int podcast_dl_proxy(const char *root, const char *url, char **out_body, size_t *out_len);

#ifdef __cplusplus
}
#endif

#endif /* FIIO_HOST_PODCAST_DL_H */
