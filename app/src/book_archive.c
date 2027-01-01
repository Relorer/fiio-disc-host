#include "book_archive.h"

#include "book_inflate.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ZIP_EOCD_SIZE 22
#define ZIP_MAX_TAIL (ZIP_EOCD_SIZE + 65535)
#define ZIP_MAX_CDIR (2 * 1024 * 1024)
#define ZIP_MAX_COMPRESSED (16 * 1024 * 1024)

typedef struct {
    char *name;
    unsigned short method;
    unsigned int flags;
    unsigned int compressed;
    unsigned int uncompressed;
    unsigned int crc;
    unsigned int local_offset;
} zip_entry;

struct book_zip {
    FILE *file;
    unsigned long long size;
    zip_entry *entries;
    size_t count;
};

static void set_error(char *error, size_t size, const char *message)
{
    if (error && size)
        snprintf(error, size, "%s", message);
}

static unsigned int rd16(const unsigned char *p)
{
    return (unsigned int)p[0] | ((unsigned int)p[1] << 8);
}

static unsigned int rd32(const unsigned char *p)
{
    return (unsigned int)p[0] | ((unsigned int)p[1] << 8) |
           ((unsigned int)p[2] << 16) | ((unsigned int)p[3] << 24);
}

static unsigned int crc32_of(const unsigned char *data, size_t length)
{
    unsigned int crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < length; ++i) {
        crc ^= data[i];
        for (int bit = 0; bit < 8; ++bit)
            crc = (crc >> 1) ^ (0xEDB88320u & (unsigned int)-(int)(crc & 1));
    }
    return ~crc;
}

book_zip *book_zip_open(const char *path, size_t max_entries,
                        char *error, size_t error_size)
{
    set_error(error, error_size, "");
    if (!path || !*path)
        return NULL;
    FILE *file = fopen(path, "rb");
    if (!file) {
        set_error(error, error_size, "cannot open archive");
        return NULL;
    }
    if (fseeko(file, 0, SEEK_END) != 0) {
        fclose(file);
        set_error(error, error_size, "cannot seek archive");
        return NULL;
    }
    off_t file_size = ftello(file);
    if (file_size < ZIP_EOCD_SIZE) {
        fclose(file);
        set_error(error, error_size, "not a zip archive");
        return NULL;
    }
    size_t tail_len = (size_t)file_size < ZIP_MAX_TAIL ? (size_t)file_size : ZIP_MAX_TAIL;
    unsigned char *tail = malloc(tail_len);
    if (!tail) {
        fclose(file);
        set_error(error, error_size, "out of memory");
        return NULL;
    }
    if (fseeko(file, (off_t)file_size - (off_t)tail_len, SEEK_SET) != 0 ||
        fread(tail, 1, tail_len, file) != tail_len) {
        free(tail);
        fclose(file);
        set_error(error, error_size, "cannot read archive tail");
        return NULL;
    }
    size_t eocd = (size_t)-1;
    for (size_t i = tail_len - ZIP_EOCD_SIZE + 1; i > 0; --i) {
        size_t pos = i - 1;
        if (rd32(tail + pos) == 0x06054b50u) {
            unsigned int comment_len = rd16(tail + pos + 20);
            if (pos + ZIP_EOCD_SIZE + comment_len <= tail_len) {
                eocd = pos;
                break;
            }
        }
    }
    if (eocd == (size_t)-1) {
        free(tail);
        fclose(file);
        set_error(error, error_size, "end of central directory missing");
        return NULL;
    }
    unsigned int total = rd16(tail + eocd + 10);
    unsigned int cdir_size = rd32(tail + eocd + 12);
    unsigned int cdir_offset = rd32(tail + eocd + 16);
    free(tail);
    if (total == 0xFFFFu || cdir_size == 0xFFFFFFFFu || cdir_offset == 0xFFFFFFFFu) {
        fclose(file);
        set_error(error, error_size, "zip64 is not supported");
        return NULL;
    }
    if (total > max_entries || cdir_size > ZIP_MAX_CDIR ||
        (unsigned long long)cdir_offset + cdir_size > (unsigned long long)file_size) {
        fclose(file);
        set_error(error, error_size, "central directory exceeds limits");
        return NULL;
    }
    unsigned char *cdir = malloc(cdir_size ? cdir_size : 1);
    if (!cdir) {
        fclose(file);
        set_error(error, error_size, "out of memory");
        return NULL;
    }
    if (cdir_size && (fseeko(file, (off_t)cdir_offset, SEEK_SET) != 0 ||
                      fread(cdir, 1, cdir_size, file) != cdir_size)) {
        free(cdir);
        fclose(file);
        set_error(error, error_size, "cannot read central directory");
        return NULL;
    }
    zip_entry *entries = total ? calloc(total, sizeof(*entries)) : NULL;
    if (total && !entries) {
        free(cdir);
        fclose(file);
        set_error(error, error_size, "out of memory");
        return NULL;
    }
    size_t pos = 0;
    bool corrupt = false;
    for (unsigned int i = 0; i < total; ++i) {
        if (pos + 46 > cdir_size || rd32(cdir + pos) != 0x02014b50u) {
            corrupt = true;
            break;
        }
        unsigned int flags = rd16(cdir + pos + 8);
        unsigned int method = rd16(cdir + pos + 10);
        unsigned int crc = rd32(cdir + pos + 16);
        unsigned int compressed = rd32(cdir + pos + 20);
        unsigned int uncompressed = rd32(cdir + pos + 24);
        unsigned int name_len = rd16(cdir + pos + 28);
        unsigned int extra_len = rd16(cdir + pos + 30);
        unsigned int comment_len = rd16(cdir + pos + 32);
        unsigned int local_offset = rd32(cdir + pos + 42);
        if (pos + 46 + name_len + extra_len + comment_len > cdir_size) {
            corrupt = true;
            break;
        }
        entries[i].name = malloc((size_t)name_len + 1);
        if (!entries[i].name) {
            corrupt = true;
            break;
        }
        memcpy(entries[i].name, cdir + pos + 46, name_len);
        entries[i].name[name_len] = '\0';
        entries[i].method = (unsigned short)method;
        entries[i].flags = flags;
        entries[i].compressed = compressed;
        entries[i].uncompressed = uncompressed;
        entries[i].crc = crc;
        entries[i].local_offset = local_offset;
        pos += 46 + name_len + extra_len + comment_len;
    }
    free(cdir);
    if (corrupt) {
        for (unsigned int i = 0; i < total; ++i)
            free(entries[i].name);
        free(entries);
        fclose(file);
        set_error(error, error_size, "corrupt central directory");
        return NULL;
    }
    book_zip *zip = calloc(1, sizeof(*zip));
    if (!zip) {
        for (unsigned int i = 0; i < total; ++i)
            free(entries[i].name);
        free(entries);
        fclose(file);
        set_error(error, error_size, "out of memory");
        return NULL;
    }
    zip->file = file;
    zip->size = (unsigned long long)file_size;
    zip->entries = entries;
    zip->count = total;
    return zip;
}

void book_zip_close(book_zip *zip)
{
    if (!zip)
        return;
    for (size_t i = 0; i < zip->count; ++i)
        free(zip->entries[i].name);
    free(zip->entries);
    if (zip->file)
        fclose(zip->file);
    free(zip);
}

size_t book_zip_count(const book_zip *zip)
{
    return zip ? zip->count : 0;
}

const char *book_zip_name_at(const book_zip *zip, size_t index)
{
    if (!zip || index >= zip->count)
        return NULL;
    return zip->entries[index].name;
}

static const zip_entry *find_entry(const book_zip *zip, const char *name)
{
    if (!zip || !name)
        return NULL;
    for (size_t i = 0; i < zip->count; ++i)
        if (strcmp(zip->entries[i].name, name) == 0)
            return &zip->entries[i];
    return NULL;
}

unsigned char *book_zip_read(book_zip *zip, const char *name, size_t max_output,
                             size_t *output_length, char *error, size_t error_size)
{
    if (output_length)
        *output_length = 0;
    set_error(error, error_size, "");
    const zip_entry *entry = find_entry(zip, name);
    if (!entry) {
        set_error(error, error_size, "entry not found");
        return NULL;
    }
    if (entry->flags & 1u) {
        set_error(error, error_size, "encrypted entry");
        return NULL;
    }
    if (entry->method != 0 && entry->method != 8) {
        set_error(error, error_size, "unsupported compression");
        return NULL;
    }
    if (entry->uncompressed > max_output) {
        set_error(error, error_size, "entry exceeds limit");
        return NULL;
    }
    size_t compressed = entry->compressed;
    if (compressed > ZIP_MAX_COMPRESSED || compressed > max_output + 65536) {
        set_error(error, error_size, "compressed entry exceeds limit");
        return NULL;
    }
    if ((unsigned long long)entry->local_offset + 30 > zip->size) {
        set_error(error, error_size, "invalid local header offset");
        return NULL;
    }
    unsigned char header[30];
    if (fseeko(zip->file, (off_t)entry->local_offset, SEEK_SET) != 0 ||
        fread(header, 1, sizeof(header), zip->file) != sizeof(header) ||
        rd32(header) != 0x04034b50u) {
        set_error(error, error_size, "invalid local header");
        return NULL;
    }
    unsigned int name_len = rd16(header + 26);
    unsigned int extra_len = rd16(header + 28);
    unsigned long long data_offset = (unsigned long long)entry->local_offset + 30 +
                                     name_len + extra_len;
    if (data_offset + compressed > zip->size) {
        set_error(error, error_size, "invalid entry data");
        return NULL;
    }
    unsigned char *compressed_data = malloc(compressed ? compressed : 1);
    if (!compressed_data) {
        set_error(error, error_size, "out of memory");
        return NULL;
    }
    if (compressed && (fseeko(zip->file, (off_t)data_offset, SEEK_SET) != 0 ||
                       fread(compressed_data, 1, compressed, zip->file) != compressed)) {
        free(compressed_data);
        set_error(error, error_size, "cannot read entry data");
        return NULL;
    }
    size_t declared = entry->uncompressed;
    unsigned char *out = malloc(declared + 1);
    if (!out) {
        free(compressed_data);
        set_error(error, error_size, "out of memory");
        return NULL;
    }
    size_t produced = 0;
    if (entry->method == 0) {
        if (compressed != declared) {
            free(compressed_data);
            free(out);
            set_error(error, error_size, "stored size mismatch");
            return NULL;
        }
        if (declared)
            memcpy(out, compressed_data, declared);
        produced = declared;
    } else if (declared > 0) {
        int inflated = book_inflate_raw(compressed_data, compressed, out, declared);
        if (inflated < 0 || (size_t)inflated != declared) {
            free(compressed_data);
            free(out);
            set_error(error, error_size, "corrupt deflate data");
            return NULL;
        }
        produced = (size_t)inflated;
    }
    free(compressed_data);
    if (produced > 0 && crc32_of(out, produced) != entry->crc) {
        free(out);
        set_error(error, error_size, "entry CRC mismatch");
        return NULL;
    }
    out[produced] = '\0';
    if (output_length)
        *output_length = produced;
    return out;
}
