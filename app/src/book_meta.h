#ifndef FIO_DISC_HOST_BOOK_META_H
#define FIO_DISC_HOST_BOOK_META_H

#include <stdbool.h>
#include <stddef.h>

#define BOOK_MAX_TITLE 256
#define BOOK_MAX_AUTHOR 128
#define BOOK_MAX_AUTHORS 8
#define BOOK_MAX_SERIES 256
#define BOOK_MAX_LANGUAGE 32
#define BOOK_MAX_DESCRIPTION 2048
#define BOOK_MAX_COVER_REF 512

typedef struct {
    char title[BOOK_MAX_TITLE];
    char authors[BOOK_MAX_AUTHORS][BOOK_MAX_AUTHOR];
    int author_count;
    char series[BOOK_MAX_SERIES];
    bool has_series_index;
    double series_index;
    char language[BOOK_MAX_LANGUAGE];
    char description[BOOK_MAX_DESCRIPTION];
    bool has_cover;
    char cover_ref[BOOK_MAX_COVER_REF];
    char cover_media[32];
    /* True when EPUB/FB2 parsing produced metadata (PDF stays false). */
    bool source_metadata;
} book_meta_t;

/* Parse bounded metadata from one book file. Leaves fields empty on damaged
 * files; the caller supplies the filename fallback. */
void book_meta_read(const char *full_path, const char *format, book_meta_t *out);

/* Extract the cover bytes described by meta->cover_ref. Caller frees. */
unsigned char *book_meta_cover(const char *full_path, const char *format, const book_meta_t *meta,
                               size_t *length_out, char *media_type, size_t media_type_size);

#endif
