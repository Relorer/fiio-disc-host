#ifndef FIIO_HOST_PODCAST_DL_H
#define FIIO_HOST_PODCAST_DL_H

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Returns JSON: {"installed":bool,"hasLibrary":bool,"mediaFolder":"/Podcasts"}. */
void podcast_dl_detect_json(const char *root, char *out, size_t out_size);

/* Queues a background episode download to <root>/<dest_rel> (using .part + rename).
 * Optionally downloads cover_url to folder.jpg in the same show directory if missing.
 * Returns HTTP status code (200/202/400/403/501) and writes a JSON response body. */
int podcast_dl_enqueue(const char *root, const char *url, const char *dest_rel,
                       const char *title, const char *cover_url,
                       char *out, size_t out_size);

/* Writes JSON array of active and recent podcast download jobs. */
void podcast_dl_list_json(char *out, size_t out_size);

/* Proxies an http(s) RSS/XML feed up to 4 MiB (CORS bypass for the browser).
 * Caller must free(*out_body) on HTTP 200. */
int podcast_dl_proxy(const char *root, const char *url, char **out_body, size_t *out_len);

#ifdef __cplusplus
}
#endif

#endif /* FIIO_HOST_PODCAST_DL_H */
