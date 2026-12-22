#ifndef FIO_DISC_TRANSMITTER_QR_H
#define FIO_DISC_TRANSMITTER_QR_H

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Largest text (in bytes) qr_encode() accepts: version 10 with ECC level M
 * in byte mode. URLs of the player are far below this. */
#define QR_MAX_TEXT 213

/* Encodes text as a QR code (byte mode, error correction level M, smallest
 * version from 1 to 10 that fits). On success *size_out receives the module
 * count (21 for version 1 up to 57 for version 10, excluding the quiet
 * zone) and *modules_out receives a malloc'd row-major buffer of
 * size*size bytes where any non-zero value means a dark module. The caller
 * owns the buffer and must free() it. Returns false for empty output
 * parameters, allocation failures and texts that do not fit. */
bool qr_encode(const char *text, int *size_out, unsigned char **modules_out);

#ifdef QR_TEST_HOOKS
/* Test-only (see scripts/tests/compare_qr.py). forced_mask < 0 selects the
 * mask by penalty like qr_encode(); otherwise the given mask 0..7 is used.
 * version_out/size_out receive the symbol geometry, modules_out the matrix
 * (same layout as qr_encode), codewords_out the interleaved payload stream
 * with codeword_count_out its length, and mask_out the mask that was used. */
bool qr_encode_debug(const char *text, int forced_mask, int *version_out, int *size_out,
                     unsigned char **modules_out, unsigned char **codewords_out,
                     int *codeword_count_out, int *mask_out);
#endif

#ifdef __cplusplus
}
#endif

#endif