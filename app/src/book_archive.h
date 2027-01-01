#ifndef FIO_DISC_HOST_BOOK_ARCHIVE_H
#define FIO_DISC_HOST_BOOK_ARCHIVE_H

#include <stdbool.h>
#include <stddef.h>

/* Read-only ZIP central-directory reader for bounded EPUB metadata/cover
 * extraction. Supports stored and deflate entries, no encryption or ZIP64. */
typedef struct book_zip book_zip;

book_zip *book_zip_open(const char *path, size_t max_entries,
                        char *error, size_t error_size);
void book_zip_close(book_zip *zip);
size_t book_zip_count(const book_zip *zip);
const char *book_zip_name_at(const book_zip *zip, size_t index);

/* Returns a NUL-terminated malloc buffer (caller frees) or NULL. Never
 * decompresses more than max_output bytes. */
unsigned char *book_zip_read(book_zip *zip, const char *name, size_t max_output,
                             size_t *output_length, char *error, size_t error_size);

#endif
