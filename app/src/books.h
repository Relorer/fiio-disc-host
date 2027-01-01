#ifndef FIO_DISC_HOST_BOOKS_H
#define FIO_DISC_HOST_BOOKS_H

#include <limits.h>
#include <stdbool.h>
#include <stddef.h>

/* Host-side books catalog, editing API and OPDS 1.2 feeds. The catalog lives
 * in the firmware process so e-readers can browse after a restart without a
 * browser being open. */

typedef enum {
    BOOKS_RESPONSE_NONE = 0,
    BOOKS_RESPONSE_BUFFER,
    BOOKS_RESPONSE_FILE,
} books_response_kind;

typedef struct {
    books_response_kind kind;
    int status;
    char reason[40];
    char content_type[80];
    char extra_headers[640];
    char *data;
    size_t length;
    char file_path[PATH_MAX];
} books_response_t;

void books_response_free(books_response_t *response);
void books_catalog_invalidate(void);

/* Handles /api/books and /api/books/... (GET/HEAD/PUT/POST). body may be
 * NULL. Returns a response description; caller sends/frees it. */
void books_handle_api(const char *root, const char *method, const char *vpath,
                      const char *query, const char *body, size_t body_length,
                      bool head_only, books_response_t *response);

/* Handles /opds and /opds/... read-only. */
void books_handle_opds(const char *root, const char *method, const char *vpath,
                       const char *query, bool head_only, books_response_t *response);

#endif
