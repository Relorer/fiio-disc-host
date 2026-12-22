/* Host-side test harness for the QR encoder. Reads texts from stdin (one
 * per line) and prints, for each text, the chosen version, mask, the
 * interleaved codeword stream and the module matrix:
 *
 *   V <version> <mask>
 *   C <hex codewords...>
 *   M <size>
 *   <size lines of '#' and '.'>
 *
 * Used by scripts/tests/compare_qr.py to validate qr.c against the
 * python-qrcode reference. Compile with -DQR_TEST_HOOKS. Not part of the
 * firmware build. */
#include "qr.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(void)
{
    char line[512];
    while (fgets(line, sizeof(line), stdin)) {
        size_t length = strlen(line);
        while (length && (line[length - 1] == '\n' || line[length - 1] == '\r'))
            line[--length] = '\0';
        if (!length)
            continue;

        int version = 0;
        int size = 0;
        int mask = -1;
        unsigned char *modules = NULL;
        unsigned char *codewords = NULL;
        int codeword_count = 0;
        if (!qr_encode_debug(line, -1, &version, &size, &modules, &codewords,
                             &codeword_count, &mask)) {
            printf("FAIL\n");
            fflush(stdout);
            continue;
        }
        printf("V %d %d\n", version, mask);
        printf("C");
        for (int i = 0; i < codeword_count; ++i)
            printf(" %02x", codewords[i]);
        printf("\nM %d\n", size);
        for (int y = 0; y < size; ++y) {
            for (int x = 0; x < size; ++x)
                putchar(modules[(size_t)y * size + x] ? '#' : '.');
            putchar('\n');
        }
        fflush(stdout);
        free(modules);
        free(codewords);
    }
    return 0;
}