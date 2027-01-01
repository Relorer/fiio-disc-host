/* Raw DEFLATE decoder for EPUB archives. Uses stb_image's public-domain
 * zlib decoder, compiled as a static implementation so it cannot clash with
 * the JPEG decoder in jpeg_stb.c. */
#define STB_IMAGE_STATIC
#define STBI_NO_JPEG
#define STBI_NO_PNG
#define STBI_NO_BMP
#define STBI_NO_PSD
#define STBI_NO_TGA
#define STBI_NO_GIF
#define STBI_NO_HDR
#define STBI_NO_PIC
#define STBI_NO_PNM
#define STBI_NO_LINEAR
#define STBI_SUPPORT_ZLIB
#define STBI_NO_STDIO
#define STB_IMAGE_IMPLEMENTATION
#if defined(__GNUC__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-parameter"
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wunused-variable"
#pragma GCC diagnostic ignored "-Wsign-compare"
#pragma GCC diagnostic ignored "-Wtype-limits"
#endif
#include "stb_image.h"
#if defined(__GNUC__)
#pragma GCC diagnostic pop
#endif

/* Some public API declarations are not defined when all image formats are
 * disabled. Provide inert static definitions so -Wunused-function does not
 * complain about "declared static but never defined". */
#if defined(__GNUC__)
static __attribute__((unused)) void stbi_set_unpremultiply_on_load(int flag)
{
    (void)flag;
}
static __attribute__((unused)) void stbi_convert_iphone_png_to_rgb(int flag)
{
    (void)flag;
}
static __attribute__((unused)) void stbi_set_unpremultiply_on_load_thread(int flag)
{
    (void)flag;
}
static __attribute__((unused)) void stbi_convert_iphone_png_to_rgb_thread(int flag)
{
    (void)flag;
}
#endif

#include "book_inflate.h"

#include <limits.h>

int book_inflate_raw(const unsigned char *input, size_t input_len,
                     unsigned char *output, size_t output_capacity)
{
    if (!input || !output || output_capacity > (size_t)INT_MAX || input_len > (size_t)INT_MAX)
        return -1;
    return stbi_zlib_decode_noheader_buffer((char *)output, (int)output_capacity,
                                            (const char *)input, (int)input_len);
}
