#ifndef FIO_DISC_HOST_BOOK_INFLATE_H
#define FIO_DISC_HOST_BOOK_INFLATE_H

#include <stddef.h>

/* Raw DEFLATE (no zlib header) into a caller-provided, bounded buffer.
 * Returns the decompressed length, or -1 on corrupt input / overflow. */
int book_inflate_raw(const unsigned char *input, size_t input_len,
                     unsigned char *output, size_t output_capacity);

#endif
