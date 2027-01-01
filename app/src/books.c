#include "books.h"

#include "app.h"
#include "book_meta.h"
#include "json_util.h"
#include "manifest_cache.h"
#include "pathutil.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define BOOKS_STATE_DIR ".fiio-disc-host"
#define BOOKS_STATE_FILE ".fiio-disc-host/books.json"
#define BOOKS_STATE_MAX (4 * 1024 * 1024)
#define BOOKS_MAX_FILES 1000
#define BOOKS_WALK_LIMIT 50000
#define BOOKS_MAX_DEPTH 8
#define BOOKS_MAX_FOLDERS 16
#define BOOKS_PAGE_SIZE 50
#define BOOKS_SB_MAX (16 * 1024 * 1024)
#define BOOK_ID_LEN 24
#define FILE_ID_LEN 24

typedef struct {
    char id[BOOK_ID_LEN];
    char path[PATH_MAX];
    char name[256];
    char format[8];
    char media_type[40];
    uint64_t size;
    time_t mtime;
    char book_id[BOOK_ID_LEN];
    int meta_index;
} build_file_t;

typedef struct {
    char id[BOOK_ID_LEN];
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
    char cover_file_id[FILE_ID_LEN];
    uint64_t updated_at;
    int file_start;
    int file_count;
    bool edit_title;
    bool edit_authors;
    bool edit_series;
    bool edit_series_index;
    bool edit_language;
    bool edit_description;
} book_t;

typedef struct {
    char id[BOOK_ID_LEN];
    char path[PATH_MAX];
    char name[256];
    char format[8];
    char media_type[40];
    uint64_t size;
    time_t mtime;
    char book_id[BOOK_ID_LEN];
} catalog_file_t;

typedef struct {
    bool valid;
    char root[PATH_MAX];
    char signature[96];
    uint64_t revision;
    bool truncated;
    char folders[BOOKS_MAX_FOLDERS][256];
    int folder_count;
    catalog_file_t *files;
    int file_count;
    book_t *books;
    int book_count;
    uint64_t updated_at;
} books_catalog_t;

typedef struct {
    char id[BOOK_ID_LEN];
    bool has_title;
    char title[BOOK_MAX_TITLE];
    bool has_authors;
    char authors[BOOK_MAX_AUTHORS][BOOK_MAX_AUTHOR];
    int author_count;
    bool has_series;
    char series[BOOK_MAX_SERIES];
    bool has_series_index;
    bool series_index_set;
    double series_index;
    bool has_language;
    char language[BOOK_MAX_LANGUAGE];
    bool has_description;
    char description[BOOK_MAX_DESCRIPTION];
} persisted_edit_t;

typedef struct {
    char path[PATH_MAX];
    char book_id[BOOK_ID_LEN];
} persisted_assignment_t;

typedef struct {
    persisted_edit_t *edits;
    size_t edit_count;
    size_t edit_cap;
    persisted_assignment_t *assignments;
    size_t assignment_count;
    size_t assignment_cap;
    bool found_file;
} persisted_state_t;

typedef struct {
    char *data;
    size_t length;
    size_t capacity;
    bool failed;
} strbuf;

static pthread_mutex_t books_lock = PTHREAD_MUTEX_INITIALIZER;
static books_catalog_t catalog;
static bool catalog_dirty = true;

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

static uint64_t fnv1a64(const char *text)
{
    uint64_t hash = 14695981039346656037ULL;
    for (const unsigned char *p = (const unsigned char *)text; *p; ++p) {
        hash ^= *p;
        hash *= 1099511628211ULL;
    }
    return hash;
}

static void make_id(const char *prefix, const char *seed, char *out, size_t out_size)
{
    snprintf(out, out_size, "%s%016llx", prefix, (unsigned long long)fnv1a64(seed));
}

static void copy_trunc(char *dst, size_t dst_size, const char *src)
{
    if (!dst_size)
        return;
    if (!src)
        src = "";
    size_t len = strlen(src);
    if (len >= dst_size)
        len = dst_size - 1;
    memcpy(dst, src, len);
    dst[len] = '\0';
}

static void trim_whitespace(char *text)
{
    size_t len = strlen(text);
    while (len > 0 && isspace((unsigned char)text[len - 1]))
        text[--len] = '\0';
    size_t start = 0;
    while (text[start] && isspace((unsigned char)text[start]))
        ++start;
    if (start)
        memmove(text, text + start, len - start + 1);
}

static void sb_reserve(strbuf *buffer, size_t extra)
{
    if (buffer->failed || buffer->length + extra <= buffer->capacity)
        return;
    if (buffer->length + extra > BOOKS_SB_MAX) {
        buffer->failed = true;
        return;
    }
    size_t capacity = buffer->capacity ? buffer->capacity : 4096;
    while (capacity < buffer->length + extra) {
        if (capacity > BOOKS_SB_MAX / 2) {
            capacity = BOOKS_SB_MAX;
            break;
        }
        capacity *= 2;
    }
    if (buffer->length + extra > capacity) {
        buffer->failed = true;
        return;
    }
    char *grown = realloc(buffer->data, capacity);
    if (!grown) {
        buffer->failed = true;
        return;
    }
    buffer->data = grown;
    buffer->capacity = capacity;
}

static void sb_append(strbuf *buffer, const char *text, size_t length)
{
    sb_reserve(buffer, length + 1);
    if (buffer->failed)
        return;
    memcpy(buffer->data + buffer->length, text, length);
    buffer->length += length;
    buffer->data[buffer->length] = '\0';
}

static void sb_string(strbuf *buffer, const char *text)
{
    if (!text)
        text = "";
    sb_append(buffer, text, strlen(text));
}

static void sb_printf(strbuf *buffer, const char *format, ...)
{
    char piece[1024];
    va_list args;
    va_start(args, format);
    int written = vsnprintf(piece, sizeof(piece), format, args);
    va_end(args);
    if (written < 0)
        return;
    size_t length = (size_t)written;
    if (length >= sizeof(piece)) {
        char *large = malloc(length + 1);
        if (!large)
            return;
        va_start(args, format);
        vsnprintf(large, length + 1, format, args);
        va_end(args);
        sb_append(buffer, large, length);
        free(large);
        return;
    }
    sb_append(buffer, piece, length);
}

static int utf8_sequence_length(const unsigned char *p, size_t remaining)
{
    unsigned char c = p[0];
    int needed;
    if (c < 0x80)
        return 1;
    if ((c & 0xE0) == 0xC0) {
        if (c < 0xC2)
            return 0;
        needed = 2;
    } else if ((c & 0xF0) == 0xE0) {
        needed = 3;
    } else if ((c & 0xF8) == 0xF0) {
        if (c > 0xF4)
            return 0;
        needed = 4;
    } else {
        return 0;
    }
    if ((size_t)needed > remaining)
        return 0;
    for (int i = 1; i < needed; ++i)
        if ((p[i] & 0xC0) != 0x80)
            return 0;
    return needed;
}

static void sb_json_string(strbuf *buffer, const char *text)
{
    sb_string(buffer, "\"");
    if (text) {
        const unsigned char *p = (const unsigned char *)text;
        size_t remaining = strlen(text);
        while (remaining > 0) {
            unsigned char c = *p;
            if (c == '"' || c == '\\') {
                sb_printf(buffer, "\\%c", c);
                ++p;
                --remaining;
            } else if (c < 0x20) {
                sb_printf(buffer, "\\u%04x", c);
                ++p;
                --remaining;
            } else if (c >= 0x80) {
                int seq = utf8_sequence_length(p, remaining);
                if (seq <= 0) {
                    sb_string(buffer, "?");
                    ++p;
                    --remaining;
                } else {
                    sb_append(buffer, (const char *)p, (size_t)seq);
                    p += seq;
                    remaining -= (size_t)seq;
                }
            } else {
                sb_append(buffer, (const char *)p, 1);
                ++p;
                --remaining;
            }
        }
    }
    sb_string(buffer, "\"");
}

static void sb_xml_escape(strbuf *buffer, const char *text)
{
    if (!text)
        return;
    const unsigned char *p = (const unsigned char *)text;
    size_t remaining = strlen(text);
    while (remaining > 0) {
        unsigned char c = *p;
        if (c == '&') {
            sb_string(buffer, "&amp;");
            ++p;
            --remaining;
        } else if (c == '<') {
            sb_string(buffer, "&lt;");
            ++p;
            --remaining;
        } else if (c == '>') {
            sb_string(buffer, "&gt;");
            ++p;
            --remaining;
        } else if (c == '"') {
            sb_string(buffer, "&quot;");
            ++p;
            --remaining;
        } else if (c == '\'') {
            sb_string(buffer, "&apos;");
            ++p;
            --remaining;
        } else if (c < 0x20 && c != '\n' && c != '\r' && c != '\t') {
            sb_string(buffer, " ");
            ++p;
            --remaining;
        } else if (c >= 0x80) {
            int seq = utf8_sequence_length(p, remaining);
            if (seq <= 0) {
                sb_string(buffer, "?");
                ++p;
                --remaining;
            } else {
                sb_append(buffer, (const char *)p, (size_t)seq);
                p += seq;
                remaining -= (size_t)seq;
            }
        } else {
            sb_append(buffer, (const char *)p, 1);
            ++p;
            --remaining;
        }
    }
}

static void sb_url_encode(strbuf *buffer, const char *text)
{
    if (!text)
        return;
    for (const unsigned char *p = (const unsigned char *)text; *p; ++p) {
        if (isalnum(*p) || *p == '-' || *p == '_' || *p == '.' || *p == '~')
            sb_append(buffer, (const char *)p, 1);
        else
            sb_printf(buffer, "%%%02X", *p);
    }
}

static bool query_has_flag(const char *query, const char *name)
{
    if (!query || !name)
        return false;
    size_t nlen = strlen(name);
    const char *p = query;
    while (*p) {
        if (strncmp(p, name, nlen) == 0 &&
            (p[nlen] == '=' || p[nlen] == '&' || p[nlen] == '\0')) {
            if (p[nlen] != '=')
                return true;
            return p[nlen + 1] == '1' || p[nlen + 1] == 't' || p[nlen + 1] == 'y';
        }
        const char *amp = strchr(p, '&');
        if (!amp)
            break;
        p = amp + 1;
    }
    return false;
}

static bool percent_decode(const char *input, char *out, size_t out_size)
{
    size_t used = 0;
    while (*input) {
        if (used + 1 >= out_size)
            return false;
        if (*input == '%' && isxdigit((unsigned char)input[1]) &&
            isxdigit((unsigned char)input[2])) {
            char hex[3] = {input[1], input[2], 0};
            out[used++] = (char)strtol(hex, NULL, 16);
            input += 3;
        } else if (*input == '+') {
            out[used++] = ' ';
            ++input;
        } else {
            out[used++] = *input++;
        }
    }
    out[used] = '\0';
    return true;
}

static bool query_param(const char *query, const char *key, char *out, size_t out_size)
{
    if (!query || !key)
        return false;
    size_t klen = strlen(key);
    const char *p = query;
    while (*p) {
        const char *amp = strchr(p, '&');
        size_t part_len = amp ? (size_t)(amp - p) : strlen(p);
        if (part_len > klen && strncmp(p, key, klen) == 0 && p[klen] == '=') {
            char raw[2048];
            size_t vlen = part_len - klen - 1;
            if (vlen >= sizeof(raw))
                vlen = sizeof(raw) - 1;
            memcpy(raw, p + klen + 1, vlen);
            raw[vlen] = '\0';
            return percent_decode(raw, out, out_size);
        }
        if (!amp)
            break;
        p = amp + 1;
    }
    return false;
}

static bool parse_page(const char *query, int *page_out)
{
    char raw[32];
    if (!query_param(query, "page", raw, sizeof(raw)) || !raw[0]) {
        *page_out = 1;
        return true;
    }
    char *end = NULL;
    long value = strtol(raw, &end, 10);
    if (!end || *end || value < 1 || value > 100000)
        return false;
    *page_out = (int)value;
    return true;
}

/* ------------------------------------------------------------------ */
/* Persistence                                                         */
/* ------------------------------------------------------------------ */

static char *read_whole_file(const char *path, size_t max_bytes, size_t *length_out)
{
    FILE *file = fopen(path, "rb");
    if (!file)
        return NULL;
    if (fseeko(file, 0, SEEK_END) != 0) {
        fclose(file);
        return NULL;
    }
    off_t size = ftello(file);
    if (size < 0 || (size_t)size > max_bytes) {
        fclose(file);
        return NULL;
    }
    if (fseeko(file, 0, SEEK_SET) != 0) {
        fclose(file);
        return NULL;
    }
    char *buffer = malloc((size_t)size + 1);
    if (!buffer) {
        fclose(file);
        return NULL;
    }
    size_t got = fread(buffer, 1, (size_t)size, file);
    fclose(file);
    buffer[got] = '\0';
    if (length_out)
        *length_out = got;
    return buffer;
}

static void persisted_state_free(persisted_state_t *state)
{
    free(state->edits);
    free(state->assignments);
    memset(state, 0, sizeof(*state));
}

static persisted_edit_t *state_add_edit(persisted_state_t *state, const char *id)
{
    if (state->edit_count == state->edit_cap) {
        size_t cap = state->edit_cap ? state->edit_cap * 2 : 16;
        if (cap > 4096)
            return NULL;
        persisted_edit_t *grown = realloc(state->edits, cap * sizeof(*grown));
        if (!grown)
            return NULL;
        state->edits = grown;
        state->edit_cap = cap;
    }
    persisted_edit_t *edit = &state->edits[state->edit_count++];
    memset(edit, 0, sizeof(*edit));
    copy_trunc(edit->id, sizeof(edit->id), id);
    return edit;
}

static persisted_assignment_t *state_add_assignment(persisted_state_t *state)
{
    if (state->assignment_count == state->assignment_cap) {
        size_t cap = state->assignment_cap ? state->assignment_cap * 2 : 32;
        if (cap > 4096)
            return NULL;
        persisted_assignment_t *grown = realloc(state->assignments, cap * sizeof(*grown));
        if (!grown)
            return NULL;
        state->assignments = grown;
        state->assignment_cap = cap;
    }
    persisted_assignment_t *assignment = &state->assignments[state->assignment_count++];
    memset(assignment, 0, sizeof(*assignment));
    return assignment;
}

static bool json_copy_string(const json_val *value, char *out, size_t out_size)
{
    if (!value || (value->type != JV_STR && value->type != JV_NULL))
        return false;
    copy_trunc(out, out_size, value->type == JV_STR ? value->str : "");
    return true;
}

static void load_persisted_state(const char *root, persisted_state_t *state)
{
    memset(state, 0, sizeof(*state));
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/%s", root, BOOKS_STATE_FILE) >= (int)sizeof(path))
        return;
    char *text = read_whole_file(path, BOOKS_STATE_MAX, NULL);
    if (!text)
        return;
    state->found_file = true;
    json_val doc;
    memset(&doc, 0, sizeof(doc));
    if (!json_value(&doc, text) || doc.type != JV_OBJ) {
        json_free(&doc);
        free(text);
        return;
    }
    const json_val *edits = json_get(&doc, "edits");
    if (edits && edits->type == JV_OBJ) {
        for (int i = 0; i < edits->count; ++i) {
            const json_val *value = &edits->children[i];
            const char *id = edits->keys[i];
            if (!id || value->type != JV_OBJ)
                continue;
            persisted_edit_t *edit = state_add_edit(state, id);
            if (!edit)
                break;
            const json_val *field = json_get(value, "title");
            if (field && json_copy_string(field, edit->title, sizeof(edit->title)))
                edit->has_title = true;
            field = json_get(value, "authors");
            if (field && field->type == JV_ARR) {
                edit->has_authors = true;
                edit->author_count = 0;
                for (int a = 0; a < field->count && edit->author_count < BOOK_MAX_AUTHORS; ++a) {
                    const json_val *author = &field->children[a];
                    if (author->type != JV_STR)
                        continue;
                    copy_trunc(edit->authors[edit->author_count], BOOK_MAX_AUTHOR, author->str);
                    trim_whitespace(edit->authors[edit->author_count]);
                    if (edit->authors[edit->author_count][0])
                        ++edit->author_count;
                }
            }
            field = json_get(value, "series");
            if (field && json_copy_string(field, edit->series, sizeof(edit->series))) {
                trim_whitespace(edit->series);
                edit->has_series = true;
            }
            field = json_get(value, "seriesIndex");
            if (field) {
                edit->has_series_index = true;
                if (field->type == JV_NUM) {
                    edit->series_index_set = true;
                    edit->series_index = field->num;
                } else {
                    edit->series_index_set = false;
                }
            }
            field = json_get(value, "language");
            if (field && json_copy_string(field, edit->language, sizeof(edit->language))) {
                trim_whitespace(edit->language);
                edit->has_language = true;
            }
            field = json_get(value, "description");
            if (field && json_copy_string(field, edit->description, sizeof(edit->description))) {
                edit->has_description = true;
            }
        }
    }
    const json_val *assignments = json_get(&doc, "assignments");
    if (assignments && assignments->type == JV_OBJ) {
        for (int i = 0; i < assignments->count; ++i) {
            const json_val *value = &assignments->children[i];
            const char *file_path = assignments->keys[i];
            if (!file_path || value->type != JV_STR || !value->str[0])
                continue;
            if (strlen(file_path) >= PATH_MAX || strlen(value->str) >= BOOK_ID_LEN)
                continue;
            persisted_assignment_t *assignment = state_add_assignment(state);
            if (!assignment)
                break;
            copy_trunc(assignment->path, sizeof(assignment->path), file_path);
            copy_trunc(assignment->book_id, sizeof(assignment->book_id), value->str);
        }
    }
    json_free(&doc);
    free(text);
}

static bool any_book_edited(const books_catalog_t *cat)
{
    for (int i = 0; i < cat->book_count; ++i) {
        const book_t *book = &cat->books[i];
        if (book->edit_title || book->edit_authors || book->edit_series ||
            book->edit_series_index || book->edit_language || book->edit_description)
            return true;
    }
    return false;
}

/* Writes books.json atomically. When override_path is non-empty that one
 * file path is saved under override_book_id instead of its current book. */
static bool save_state_locked(const char *root, const char *override_path,
                              const char *override_book_id)
{
    strbuf out = {0};
    sb_string(&out, "{\"version\":1,\"edits\":{");
    bool first_edit = true;
    for (int i = 0; i < catalog.book_count; ++i) {
        const book_t *book = &catalog.books[i];
        if (!book->edit_title && !book->edit_authors && !book->edit_series &&
            !book->edit_series_index && !book->edit_language && !book->edit_description)
            continue;
        if (!first_edit)
            sb_string(&out, ",");
        first_edit = false;
        sb_json_string(&out, book->id);
        sb_string(&out, ":{");
        bool first_field = true;
        if (book->edit_title) {
            sb_string(&out, "\"title\":");
            sb_json_string(&out, book->title);
            first_field = false;
        }
        if (book->edit_authors) {
            if (!first_field)
                sb_string(&out, ",");
            first_field = false;
            sb_string(&out, "\"authors\":[");
            for (int a = 0; a < book->author_count; ++a) {
                if (a)
                    sb_string(&out, ",");
                sb_json_string(&out, book->authors[a]);
            }
            sb_string(&out, "]");
        }
        if (book->edit_series) {
            if (!first_field)
                sb_string(&out, ",");
            first_field = false;
            sb_string(&out, "\"series\":");
            sb_json_string(&out, book->series);
        }
        if (book->edit_series_index) {
            if (!first_field)
                sb_string(&out, ",");
            first_field = false;
            sb_string(&out, "\"seriesIndex\":");
            if (book->has_series_index)
                sb_printf(&out, "%.17g", book->series_index);
            else
                sb_string(&out, "null");
        }
        if (book->edit_language) {
            if (!first_field)
                sb_string(&out, ",");
            first_field = false;
            sb_string(&out, "\"language\":");
            sb_json_string(&out, book->language);
        }
        if (book->edit_description) {
            if (!first_field)
                sb_string(&out, ",");
            sb_string(&out, "\"description\":");
            sb_json_string(&out, book->description);
        }
        sb_string(&out, "}");
    }
    sb_string(&out, "},\"assignments\":{");
    for (int i = 0; i < catalog.file_count; ++i) {
        const catalog_file_t *file = &catalog.files[i];
        const char *book_id = file->book_id;
        if (override_path && override_book_id && strcmp(file->path, override_path) == 0)
            book_id = override_book_id;
        if (i)
            sb_string(&out, ",");
        sb_json_string(&out, file->path);
        sb_string(&out, ":");
        sb_json_string(&out, book_id);
    }
    sb_string(&out, "}}\n");
    if (out.failed) {
        free(out.data);
        return false;
    }
    char dir_path[PATH_MAX];
    char final_path[PATH_MAX];
    char new_path[PATH_MAX + 8];
    if (snprintf(dir_path, sizeof(dir_path), "%s/%s", root, BOOKS_STATE_DIR) >= (int)sizeof(dir_path) ||
        snprintf(final_path, sizeof(final_path), "%s/%s", root, BOOKS_STATE_FILE) >= (int)sizeof(final_path) ||
        snprintf(new_path, sizeof(new_path), "%s.new", final_path) >= (int)sizeof(new_path)) {
        free(out.data);
        return false;
    }
    mkdir(dir_path, 0755);
    FILE *file = fopen(new_path, "wb");
    if (!file) {
        free(out.data);
        return false;
    }
    bool ok = fwrite(out.data, 1, out.length, file) == out.length;
    if (ok)
        ok = fflush(file) == 0;
#ifndef _WIN32
    if (ok)
        fsync(fileno(file));
#endif
    if (fclose(file) != 0)
        ok = false;
    free(out.data);
    if (!ok) {
        unlink(new_path);
        return false;
    }
    if (rename(new_path, final_path) != 0) {
        unlink(new_path);
        return false;
    }
    return true;
}

/* ------------------------------------------------------------------ */
/* Folder scope and filesystem walk                                    */
/* ------------------------------------------------------------------ */

static bool valid_book_folder(const char *folder)
{
    if (!folder || folder[0] != '/' || strlen(folder) >= 256)
        return false;
    const char *p = folder;
    while (*p) {
        if (*p == '\\' || *p == '"' || (unsigned char)*p < 0x20)
            return false;
        if (p[0] == '/' && p[1] == '.')
            return false;
        ++p;
    }
    return true;
}

static void normalize_book_folder(const char *input, char *out, size_t out_size)
{
    char clean[256];
    copy_trunc(clean, sizeof(clean), input);
    trim_whitespace(clean);
    size_t len = strlen(clean);
    while (len > 1 && clean[len - 1] == '/')
        clean[--len] = '\0';
    if (!clean[0])
        copy_trunc(clean, sizeof(clean), "/");
    if (clean[0] != '/') {
        size_t clean_len = strlen(clean);
        if (clean_len + 2 <= sizeof(clean)) {
            memmove(clean + 1, clean, clean_len + 1);
            clean[0] = '/';
        } else {
            copy_trunc(clean, sizeof(clean), "/");
        }
    }
    copy_trunc(out, out_size, clean);
}

static void add_book_folder(char folders[BOOKS_MAX_FOLDERS][256], int *count, const char *input)
{
    char folder[256];
    normalize_book_folder(input, folder, sizeof(folder));
    if (!valid_book_folder(folder))
        return;
    for (int i = 0; i < *count; ++i)
        if (!strcmp(folders[i], folder))
            return;
    if (*count < BOOKS_MAX_FOLDERS)
        copy_trunc(folders[(*count)++], 256, folder);
}

static void load_book_folders(const char *root, char folders[BOOKS_MAX_FOLDERS][256], int *count)
{
    *count = 0;
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/%s/state.json", root, BOOKS_STATE_DIR) < (int)sizeof(path)) {
        char *text = read_whole_file(path, 4 * 1024 * 1024, NULL);
        if (text) {
            json_val doc;
            memset(&doc, 0, sizeof(doc));
            bool parsed = json_value(&doc, text) && doc.type == JV_OBJ;
            const json_val *settings = parsed ? json_get(&doc, "settings") : NULL;
            const json_val *list = settings && settings->type == JV_OBJ ? json_get(settings, "bookFolders") : NULL;
            if (list && list->type == JV_ARR) {
                for (int i = 0; i < list->count; ++i)
                    if (list->children[i].type == JV_STR)
                        add_book_folder(folders, count, list->children[i].str);
                json_free(&doc);
                free(text);
                return;
            }
            json_free(&doc);
            free(text);
        }
    }
    add_book_folder(folders, count, "/Books");
}

static bool book_format_for_name(const char *name, char *format, size_t format_size,
                                 char *media_type, size_t media_size)
{
    const char *dot = strrchr(name, '.');
    if (!dot)
        return false;
    if (!strcasecmp(dot, ".epub")) {
        copy_trunc(format, format_size, "epub");
        copy_trunc(media_type, media_size, "application/epub+zip");
        return true;
    }
    if (!strcasecmp(dot, ".fb2")) {
        copy_trunc(format, format_size, "fb2");
        copy_trunc(media_type, media_size, "application/fb2+xml");
        return true;
    }
    if (!strcasecmp(dot, ".pdf")) {
        copy_trunc(format, format_size, "pdf");
        copy_trunc(media_type, media_size, "application/pdf");
        return true;
    }
    return false;
}

static void print_book_stem(const char *name, char *out, size_t out_size)
{
    const char *dot = strrchr(name, '.');
    size_t len = dot ? (size_t)(dot - name) : strlen(name);
    if (len >= out_size)
        len = out_size - 1;
    memcpy(out, name, len);
    out[len] = '\0';
    trim_whitespace(out);
    if (!out[0])
        copy_trunc(out, out_size, name);
}

static void walk_books_folder(const char *root, const char *folder_vpath,
                              int depth, size_t *seen, build_file_t *files,
                              size_t *file_count, bool *truncated)
{
    if (*truncated)
        return;
    char *full_dir = malloc(PATH_MAX);
    char *full = malloc(PATH_MAX);
    char *child = malloc(PATH_MAX);
    if (!full_dir || !full || !child) {
        free(full_dir);
        free(full);
        free(child);
        *truncated = true;
        return;
    }
    if (!strcmp(folder_vpath, "/"))
        copy_trunc(full_dir, PATH_MAX, root);
    else if (snprintf(full_dir, PATH_MAX, "%s%s", root, folder_vpath) >= PATH_MAX) {
        free(full_dir);
        free(full);
        free(child);
        return;
    }
    DIR *dir = opendir(full_dir);
    if (!dir) {
        free(full_dir);
        free(full);
        free(child);
        return;
    }
    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        if (*truncated || *seen >= BOOKS_WALK_LIMIT)
            break;
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, ".."))
            continue;
        if (entry->d_name[0] == '.' || !strcmp(entry->d_name, "System Volume Information"))
            continue;
        ++*seen;
        if (snprintf(full, PATH_MAX, "%s/%s", full_dir, entry->d_name) >= PATH_MAX)
            continue;
        struct stat info;
        if (lstat(full, &info) != 0)
            continue;
        if (S_ISDIR(info.st_mode)) {
            if (depth >= BOOKS_MAX_DEPTH) {
                *truncated = true;
                continue;
            }
            if (snprintf(child, PATH_MAX, "%s/%s",
                         !strcmp(folder_vpath, "/") ? "" : folder_vpath,
                         entry->d_name) >= PATH_MAX)
                continue;
            walk_books_folder(root, child, depth + 1, seen, files, file_count, truncated);
            continue;
        }
        if (!S_ISREG(info.st_mode))
            continue;
        char format[8] = {0};
        char media[40] = {0};
        if (!book_format_for_name(entry->d_name, format, sizeof(format), media, sizeof(media)))
            continue;
        if (*file_count >= BOOKS_MAX_FILES) {
            *truncated = true;
            break;
        }
        build_file_t *file = &files[(*file_count)++];
        memset(file, 0, sizeof(*file));
        if (snprintf(file->path, sizeof(file->path), "%s/%s",
                     !strcmp(folder_vpath, "/") ? "" : folder_vpath,
                     entry->d_name) >= (int)sizeof(file->path))
            continue;
        copy_trunc(file->name, sizeof(file->name), entry->d_name);
        copy_trunc(file->format, sizeof(file->format), format);
        copy_trunc(file->media_type, sizeof(file->media_type), media);
        file->size = info.st_size > 0 ? (uint64_t)info.st_size : 0;
        file->mtime = info.st_mtime;
        make_id("bf-", file->path, file->id, sizeof(file->id));
    }
    closedir(dir);
    free(full_dir);
    free(full);
    free(child);
    if (*seen >= BOOKS_WALK_LIMIT)
        *truncated = true;
}

static int build_file_compare(const void *left, const void *right)
{
    const build_file_t *a = left;
    const build_file_t *b = right;
    return strcmp(a->path, b->path);
}

static int build_file_book_compare(const void *left, const void *right)
{
    const build_file_t *a = left;
    const build_file_t *b = right;
    int by_book = strcmp(a->book_id, b->book_id);
    return by_book ? by_book : strcmp(a->path, b->path);
}

/* ------------------------------------------------------------------ */
/* Grouping and metadata aggregation                                   */
/* ------------------------------------------------------------------ */

static void grouping_key(const char *path, char *dir, size_t dir_size,
                         char *stem, size_t stem_size)
{
    const char *slash = strrchr(path, '/');
    if (slash) {
        size_t dir_len = slash == path ? 1 : (size_t)(slash - path);
        if (dir_len >= dir_size)
            dir_len = dir_size - 1;
        memcpy(dir, path, dir_len);
        dir[dir_len] = '\0';
    } else {
        copy_trunc(dir, dir_size, "/");
    }
    const char *name = slash ? slash + 1 : path;
    const char *dot = strrchr(name, '.');
    size_t len = dot ? (size_t)(dot - name) : strlen(name);
    if (len >= stem_size)
        len = stem_size - 1;
    for (size_t i = 0; i < len; ++i)
        stem[i] = (char)tolower((unsigned char)name[i]);
    stem[len] = '\0';
}

static bool meta_conflicts(const book_meta_t *a, const book_meta_t *b)
{
    if (a->source_metadata && b->source_metadata) {
        if (a->title[0] && b->title[0] && strcasecmp(a->title, b->title) != 0)
            return true;
        if (a->series[0] && b->series[0] && strcasecmp(a->series, b->series) != 0)
            return true;
    }
    if (a->author_count > 0 && b->author_count > 0) {
        if (a->author_count != b->author_count)
            return true;
        for (int i = 0; i < a->author_count; ++i)
            if (strcasecmp(a->authors[i], b->authors[i]) != 0)
                return true;
    }
    return false;
}

static int book_id_in_use(const build_file_t *files, size_t count, const char *id)
{
    for (size_t i = 0; i < count; ++i)
        if (files[i].book_id[0] && !strcmp(files[i].book_id, id))
            return 1;
    return 0;
}

static void new_book_id_for_path(const char *seed_prefix, const char *path,
                                 const build_file_t *files, size_t count,
                                 char *out, size_t out_size)
{
    char seed[PATH_MAX + 32];
    for (int salt = 0; salt < 100; ++salt) {
        if (!salt)
            snprintf(seed, sizeof(seed), "%s%s", seed_prefix, path);
        else
            snprintf(seed, sizeof(seed), "%s%s#%d", seed_prefix, path, salt);
        make_id("bk-", seed, out, out_size);
        if (!book_id_in_use(files, count, out))
            return;
    }
}

static const persisted_assignment_t *find_assignment(const persisted_state_t *state,
                                                     const char *path)
{
    for (size_t i = 0; i < state->assignment_count; ++i)
        if (!strcmp(state->assignments[i].path, path))
            return &state->assignments[i];
    return NULL;
}

static const persisted_edit_t *find_edit(const persisted_state_t *state, const char *id)
{
    for (size_t i = 0; i < state->edit_count; ++i)
        if (!strcmp(state->edits[i].id, id))
            return &state->edits[i];
    return NULL;
}

static int meta_score(const book_meta_t *meta, const char *format)
{
    int score = 0;
    if (meta->title[0]) score += 1;
    if (meta->author_count > 0) score += 2;
    if (meta->series[0]) score += 1;
    if (meta->language[0]) score += 1;
    if (meta->description[0]) score += 1;
    if (meta->has_cover) score += 4;
    if (strcasecmp(format, "pdf") != 0) score += 1;
    return score;
}

static bool build_catalog(const char *root, books_catalog_t *out, char *error, size_t error_size)
{
    memset(out, 0, sizeof(*out));
    copy_trunc(out->root, sizeof(out->root), root);
    persisted_state_t state;
    load_persisted_state(root, &state);
    load_book_folders(root, out->folders, &out->folder_count);

    build_file_t *files = calloc(BOOKS_MAX_FILES, sizeof(*files));
    if (!files) {
        if (error && error_size)
            snprintf(error, error_size, "out of memory");
        persisted_state_free(&state);
        return false;
    }
    size_t file_count = 0;
    size_t seen = 0;
    bool truncated = false;
    for (int i = 0; i < out->folder_count && !truncated; ++i)
        walk_books_folder(root, out->folders[i], 0, &seen, files, &file_count, &truncated);
    qsort(files, file_count, sizeof(*files), build_file_compare);
    /* Remove duplicates from overlapping folders. */
    size_t unique_count = 0;
    for (size_t i = 0; i < file_count; ++i) {
        if (unique_count > 0 && !strcmp(files[unique_count - 1].path, files[i].path))
            continue;
        if (unique_count != i)
            files[unique_count] = files[i];
        ++unique_count;
    }
    file_count = unique_count;
    out->truncated = truncated;

    book_meta_t *metas = calloc(file_count ? file_count : 1, sizeof(*metas));
    if (!metas) {
        free(files);
        persisted_state_free(&state);
        if (error && error_size)
            snprintf(error, error_size, "out of memory");
        return false;
    }
    for (size_t i = 0; i < file_count; ++i) {
        char full[PATH_MAX];
        if (snprintf(full, sizeof(full), "%s%s", root, files[i].path) < (int)sizeof(full))
            book_meta_read(full, files[i].format, &metas[i]);
        if (!metas[i].title[0])
            print_book_stem(files[i].name, metas[i].title, sizeof(metas[i].title));
        files[i].meta_index = (int)i;
        files[i].book_id[0] = '\0';
        const persisted_assignment_t *assignment = find_assignment(&state, files[i].path);
        if (assignment && strncmp(assignment->book_id, "bk-", 3) == 0 &&
            strlen(assignment->book_id) < BOOK_ID_LEN)
            copy_trunc(files[i].book_id, sizeof(files[i].book_id), assignment->book_id);
    }

    bool *processed = calloc(file_count ? file_count : 1, sizeof(*processed));
    int *group = malloc(BOOKS_MAX_FILES * sizeof(*group));
    char (*existing_ids)[BOOK_ID_LEN] = malloc((size_t)BOOKS_MAX_FILES * BOOK_ID_LEN);
    int *existing_rep = malloc(BOOKS_MAX_FILES * sizeof(*existing_rep));
    char (*created_ids)[BOOK_ID_LEN] = malloc((size_t)BOOKS_MAX_FILES * BOOK_ID_LEN);
    int *created_rep = malloc(BOOKS_MAX_FILES * sizeof(*created_rep));
    char *dir_i = malloc(PATH_MAX);
    char *dir_j = malloc(PATH_MAX);
    char *stem_i = malloc(256);
    char *stem_j = malloc(256);
    if (!processed || !group || !existing_ids || !existing_rep || !created_ids ||
        !created_rep || !dir_i || !dir_j || !stem_i || !stem_j) {
        free(processed);
        free(group);
        free(existing_ids);
        free(existing_rep);
        free(created_ids);
        free(created_rep);
        free(dir_i);
        free(dir_j);
        free(stem_i);
        free(stem_j);
        free(metas);
        free(files);
        persisted_state_free(&state);
        if (error && error_size)
            snprintf(error, error_size, "out of memory");
        return false;
    }
    for (size_t i = 0; i < file_count; ++i) {
        if (processed[i])
            continue;
        grouping_key(files[i].path, dir_i, PATH_MAX, stem_i, 256);
        /* Collect the group indices. */
        int group_count = 0;
        for (size_t j = i; j < file_count; ++j) {
            if (processed[j])
                continue;
            grouping_key(files[j].path, dir_j, PATH_MAX, stem_j, 256);
            if (!strcmp(dir_i, dir_j) && !strcmp(stem_i, stem_j)) {
                group[group_count++] = (int)j;
                processed[j] = true;
            }
        }
        /* Unique saved book IDs in the group. */
        int existing_count = 0;
        for (int g = 0; g < group_count; ++g) {
            int fi = group[g];
            if (!files[fi].book_id[0])
                continue;
            int found = -1;
            for (int k = 0; k < existing_count; ++k)
                if (!strcmp(existing_ids[k], files[fi].book_id)) {
                    found = k;
                    break;
                }
            if (found < 0 && existing_count < BOOKS_MAX_FILES) {
                copy_trunc(existing_ids[existing_count], BOOK_ID_LEN, files[fi].book_id);
                existing_rep[existing_count] = fi;
                ++existing_count;
            }
        }
        /* New groups created while processing unassigned members of this group. */
        int created_count = 0;
        for (int g = 0; g < group_count; ++g) {
            int fi = group[g];
            if (files[fi].book_id[0])
                continue;
            if (existing_count > 1) {
                new_book_id_for_path("book:", files[fi].path, files, file_count,
                                     files[fi].book_id, sizeof(files[fi].book_id));
                continue;
            }
            if (existing_count == 1) {
                const book_meta_t *existing_meta = &metas[existing_rep[0]];
                if (!meta_conflicts(existing_meta, &metas[fi])) {
                    copy_trunc(files[fi].book_id, sizeof(files[fi].book_id), existing_ids[0]);
                } else {
                    new_book_id_for_path("book:", files[fi].path, files, file_count,
                                         files[fi].book_id, sizeof(files[fi].book_id));
                }
                continue;
            }
            int chosen = -1;
            for (int c = 0; c < created_count; ++c)
                if (!meta_conflicts(&metas[created_rep[c]], &metas[fi])) {
                    chosen = c;
                    break;
                }
            if (chosen >= 0) {
                copy_trunc(files[fi].book_id, sizeof(files[fi].book_id), created_ids[chosen]);
            } else {
                new_book_id_for_path("book:", files[fi].path, files, file_count,
                                     files[fi].book_id, sizeof(files[fi].book_id));
                if (created_count < BOOKS_MAX_FILES) {
                    copy_trunc(created_ids[created_count], BOOK_ID_LEN, files[fi].book_id);
                    created_rep[created_count] = fi;
                    ++created_count;
                }
            }
        }
    }
    free(processed);
    free(group);
    free(existing_ids);
    free(existing_rep);
    free(created_ids);
    free(created_rep);
    free(dir_i);
    free(dir_j);
    free(stem_i);
    free(stem_j);

    qsort(files, file_count, sizeof(*files), build_file_book_compare);
    out->files = calloc(file_count ? file_count : 1, sizeof(*out->files));
    out->books = calloc(file_count ? file_count : 1, sizeof(*out->books));
    if (!out->files || !out->books) {
        free(out->files);
        free(out->books);
        out->files = NULL;
        out->books = NULL;
        free(metas);
        free(files);
        persisted_state_free(&state);
        if (error && error_size)
            snprintf(error, error_size, "out of memory");
        return false;
    }
    int book_count = 0;
    int file_index = 0;
    while (file_index < (int)file_count) {
        int start = file_index;
        const char *book_id = files[file_index].book_id;
        while (file_index < (int)file_count && !strcmp(files[file_index].book_id, book_id))
            ++file_index;
        book_t *book = &out->books[book_count++];
        memset(book, 0, sizeof(*book));
        copy_trunc(book->id, sizeof(book->id), book_id);
        book->file_start = start;
        book->file_count = file_index - start;
        int best = -1;
        int best_score = -1;
        for (int j = start; j < file_index; ++j) {
            const book_meta_t *meta = &metas[files[j].meta_index];
            int score = meta_score(meta, files[j].format);
            if (score > best_score) {
                best_score = score;
                best = j;
            }
        }
        if (best >= 0) {
            const book_meta_t *meta = &metas[files[best].meta_index];
            copy_trunc(book->title, sizeof(book->title), meta->title);
            book->author_count = meta->author_count;
            for (int a = 0; a < meta->author_count; ++a)
                copy_trunc(book->authors[a], BOOK_MAX_AUTHOR, meta->authors[a]);
            copy_trunc(book->series, sizeof(book->series), meta->series);
            book->has_series_index = meta->has_series_index;
            book->series_index = meta->series_index;
            copy_trunc(book->language, sizeof(book->language), meta->language);
            copy_trunc(book->description, sizeof(book->description), meta->description);
            if (meta->has_cover) {
                book->has_cover = true;
                copy_trunc(book->cover_ref, sizeof(book->cover_ref), meta->cover_ref);
                copy_trunc(book->cover_media, sizeof(book->cover_media), meta->cover_media);
                copy_trunc(book->cover_file_id, sizeof(book->cover_file_id), files[best].id);
            }
        }
        if (!book->has_cover) {
            for (int j = start; j < file_index; ++j) {
                const book_meta_t *meta = &metas[files[j].meta_index];
                if (meta->has_cover) {
                    book->has_cover = true;
                    copy_trunc(book->cover_ref, sizeof(book->cover_ref), meta->cover_ref);
                    copy_trunc(book->cover_media, sizeof(book->cover_media), meta->cover_media);
                    copy_trunc(book->cover_file_id, sizeof(book->cover_file_id), files[j].id);
                    break;
                }
            }
        }
        if (!book->title[0])
            print_book_stem(files[start].name, book->title, sizeof(book->title));
        book->updated_at = 0;
        for (int j = start; j < file_index; ++j)
            if ((uint64_t)files[j].mtime > book->updated_at)
                book->updated_at = (uint64_t)files[j].mtime;
        if (book->updated_at > out->updated_at)
            out->updated_at = book->updated_at;
        const persisted_edit_t *edit = find_edit(&state, book->id);
        if (edit) {
            if (edit->has_title && edit->title[0]) {
                copy_trunc(book->title, sizeof(book->title), edit->title);
                book->edit_title = true;
            }
            if (edit->has_authors) {
                book->author_count = edit->author_count;
                for (int a = 0; a < edit->author_count; ++a)
                    copy_trunc(book->authors[a], BOOK_MAX_AUTHOR, edit->authors[a]);
                book->edit_authors = true;
            }
            if (edit->has_series) {
                copy_trunc(book->series, sizeof(book->series), edit->series);
                book->edit_series = true;
            }
            if (edit->has_series_index) {
                book->has_series_index = edit->series_index_set;
                book->series_index = edit->series_index;
                book->edit_series_index = true;
            }
            if (edit->has_language) {
                copy_trunc(book->language, sizeof(book->language), edit->language);
                book->edit_language = true;
            }
            if (edit->has_description) {
                copy_trunc(book->description, sizeof(book->description), edit->description);
                book->edit_description = true;
            }
        }
        for (int j = start; j < file_index; ++j) {
            catalog_file_t *dst = &out->files[j];
            memset(dst, 0, sizeof(*dst));
            copy_trunc(dst->name, sizeof(dst->name), files[j].name);
            copy_trunc(dst->path, sizeof(dst->path), files[j].path);
            copy_trunc(dst->format, sizeof(dst->format), files[j].format);
            copy_trunc(dst->media_type, sizeof(dst->media_type), files[j].media_type);
            dst->id[0] = '\0';
            copy_trunc(dst->id, sizeof(dst->id), files[j].id);
            copy_trunc(dst->book_id, sizeof(dst->book_id), files[j].book_id);
            dst->size = files[j].size;
            dst->mtime = files[j].mtime;
        }
    }
    out->book_count = book_count;
    out->file_count = (int)file_count;
    free(metas);
    free(files);
    persisted_state_free(&state);
    return true;
}

static void catalog_free(books_catalog_t *cat)
{
    free(cat->files);
    free(cat->books);
    memset(cat, 0, sizeof(*cat));
}

static bool ensure_catalog_locked(const char *root, size_t root_len, bool force,
                                  char *error, size_t error_size)
{
    if (!root || !*root) {
        if (error && error_size)
            snprintf(error, error_size, "share root missing");
        return false;
    }
    (void)root_len;
    char signature[96] = {0};
    if (!force && !catalog_dirty && catalog.valid && !strcmp(catalog.root, root)) {
        manifest_snapshot_t *snap = manifest_cache_get(root, false);
        if (snap) {
            copy_trunc(signature, sizeof(signature), snap->etag);
            manifest_snapshot_release(snap);
            if (!strcmp(signature, catalog.signature))
                return true;
        }
        force = true;
    } else if (force) {
        manifest_snapshot_t *snap = manifest_cache_get(root, true);
        if (snap) {
            copy_trunc(signature, sizeof(signature), snap->etag);
            manifest_snapshot_release(snap);
        }
    }
    if (!signature[0]) {
        manifest_snapshot_t *snap = manifest_cache_get(root, false);
        if (snap) {
            copy_trunc(signature, sizeof(signature), snap->etag);
            manifest_snapshot_release(snap);
        }
    }
    books_catalog_t fresh;
    if (!build_catalog(root, &fresh, error, error_size))
        return false;
    static uint64_t revision_counter;
    fresh.revision = ++revision_counter;
    fresh.valid = true;
    copy_trunc(fresh.signature, sizeof(fresh.signature), signature);
    catalog_free(&catalog);
    catalog = fresh;
    catalog_dirty = false;
    /* Persist automatic assignments so IDs survive restarts and additions. */
    if (catalog.file_count > 0 || any_book_edited(&catalog))
        save_state_locked(root, NULL, NULL);
    return true;
}

static void catalog_invalidate_locked(void)
{
    catalog_dirty = true;
    catalog.valid = false;
}

void books_catalog_invalidate(void)
{
    pthread_mutex_lock(&books_lock);
    catalog_invalidate_locked();
    pthread_mutex_unlock(&books_lock);
}

/* ------------------------------------------------------------------ */
/* JSON rendering and API responses                                    */
/* ------------------------------------------------------------------ */

static const book_t *find_book(const char *id)
{
    if (!id)
        return NULL;
    for (int i = 0; i < catalog.book_count; ++i)
        if (!strcmp(catalog.books[i].id, id))
            return &catalog.books[i];
    return NULL;
}

static book_t *find_book_mut(const char *id)
{
    if (!id)
        return NULL;
    for (int i = 0; i < catalog.book_count; ++i)
        if (!strcmp(catalog.books[i].id, id))
            return &catalog.books[i];
    return NULL;
}

static const catalog_file_t *find_file(const char *id)
{
    if (!id)
        return NULL;
    for (int i = 0; i < catalog.file_count; ++i)
        if (!strcmp(catalog.files[i].id, id))
            return &catalog.files[i];
    return NULL;
}

static catalog_file_t *find_file_mut(const char *id)
{
    if (!id)
        return NULL;
    for (int i = 0; i < catalog.file_count; ++i)
        if (!strcmp(catalog.files[i].id, id))
            return &catalog.files[i];
    return NULL;
}

static void sb_book_json(strbuf *sb, const book_t *book)
{
    sb_string(sb, "{\"id\":");
    sb_json_string(sb, book->id);
    sb_string(sb, ",\"title\":");
    sb_json_string(sb, book->title);
    sb_string(sb, ",\"authors\":[");
    for (int a = 0; a < book->author_count; ++a) {
        if (a)
            sb_string(sb, ",");
        sb_json_string(sb, book->authors[a]);
    }
    sb_string(sb, "],\"series\":");
    if (book->series[0])
        sb_json_string(sb, book->series);
    else
        sb_string(sb, "null");
    sb_string(sb, ",\"seriesIndex\":");
    if (book->has_series_index)
        sb_printf(sb, "%.17g", book->series_index);
    else
        sb_string(sb, "null");
    sb_string(sb, ",\"language\":");
    if (book->language[0])
        sb_json_string(sb, book->language);
    else
        sb_string(sb, "null");
    sb_string(sb, ",\"description\":");
    if (book->description[0])
        sb_json_string(sb, book->description);
    else
        sb_string(sb, "null");
    sb_string(sb, ",\"hasCover\":");
    sb_string(sb, book->has_cover ? "true" : "false");
    if (book->has_cover) {
        sb_string(sb, ",\"coverUrl\":\"/api/books/book/");
        sb_string(sb, book->id);
        sb_string(sb, "/cover\"");
    }
    sb_printf(sb, ",\"updatedAt\":%llu,\"files\":[", (unsigned long long)book->updated_at);
    for (int j = book->file_start; j < book->file_start + book->file_count; ++j) {
        const catalog_file_t *file = &catalog.files[j];
        if (j != book->file_start)
            sb_string(sb, ",");
        sb_string(sb, "{\"id\":");
        sb_json_string(sb, file->id);
        sb_string(sb, ",\"name\":");
        sb_json_string(sb, file->name);
        sb_string(sb, ",\"path\":");
        sb_json_string(sb, file->path);
        sb_string(sb, ",\"format\":");
        sb_json_string(sb, file->format);
        sb_string(sb, ",\"mediaType\":");
        sb_json_string(sb, file->media_type);
        sb_printf(sb, ",\"size\":%llu,\"downloadUrl\":\"/api/books/files/%s/download\"}",
                  (unsigned long long)file->size, file->id);
    }
    sb_string(sb, "]}");
}

static void response_reset(books_response_t *response)
{
    memset(response, 0, sizeof(*response));
}

static void set_reason_for_status(books_response_t *response, int status)
{
    response->status = status;
    switch (status) {
    case 200: copy_trunc(response->reason, sizeof(response->reason), "OK"); break;
    case 201: copy_trunc(response->reason, sizeof(response->reason), "Created"); break;
    case 204: copy_trunc(response->reason, sizeof(response->reason), "No Content"); break;
    case 400: copy_trunc(response->reason, sizeof(response->reason), "Bad Request"); break;
    case 403: copy_trunc(response->reason, sizeof(response->reason), "Forbidden"); break;
    case 404: copy_trunc(response->reason, sizeof(response->reason), "Not Found"); break;
    case 405: copy_trunc(response->reason, sizeof(response->reason), "Method Not Allowed"); break;
    case 409: copy_trunc(response->reason, sizeof(response->reason), "Conflict"); break;
    case 413: copy_trunc(response->reason, sizeof(response->reason), "Payload Too Large"); break;
    case 500: copy_trunc(response->reason, sizeof(response->reason), "Internal Server Error"); break;
    default: copy_trunc(response->reason, sizeof(response->reason), "OK"); break;
    }
}

static void set_text_response(books_response_t *response, int status, const char *text,
                              const char *extra_headers)
{
    response_reset(response);
    set_reason_for_status(response, status);
    response->kind = BOOKS_RESPONSE_BUFFER;
    copy_trunc(response->content_type, sizeof(response->content_type), "text/plain; charset=utf-8");
    copy_trunc(response->extra_headers, sizeof(response->extra_headers),
               extra_headers ? extra_headers : "Cache-Control: no-store\r\n");
    size_t len = text ? strlen(text) : 0;
    response->data = malloc(len + 1);
    if (response->data) {
        if (len)
            memcpy(response->data, text, len);
        response->data[len] = '\0';
        response->length = len;
    } else {
        response->length = 0;
    }
}

static void set_json_buffer_response(books_response_t *response, int status, strbuf *sb)
{
    response_reset(response);
    set_reason_for_status(response, status);
    if (sb->failed || !sb->data) {
        free(sb->data);
        set_text_response(response, 500, "Out of memory.\n", NULL);
        return;
    }
    response->kind = BOOKS_RESPONSE_BUFFER;
    copy_trunc(response->content_type, sizeof(response->content_type),
               "application/json; charset=utf-8");
    copy_trunc(response->extra_headers, sizeof(response->extra_headers),
               "Cache-Control: no-store\r\n");
    response->data = sb->data;
    response->length = sb->length;
    sb->data = NULL;
    sb->length = sb->capacity = 0;
}

static void set_buffer_response(books_response_t *response, int status, const char *content_type,
                                char *data, size_t length)
{
    response_reset(response);
    set_reason_for_status(response, status);
    response->kind = BOOKS_RESPONSE_BUFFER;
    copy_trunc(response->content_type, sizeof(response->content_type), content_type);
    copy_trunc(response->extra_headers, sizeof(response->extra_headers),
               "Cache-Control: no-store\r\n");
    response->data = data;
    response->length = length;
}

void books_response_free(books_response_t *response)
{
    if (!response)
        return;
    free(response->data);
    response->data = NULL;
    response->length = 0;
}

static const catalog_file_t *book_cover_file(const book_t *book)
{
    if (!book || !book->has_cover)
        return NULL;
    return find_file(book->cover_file_id);
}

static void fill_file_response(const char *root, const catalog_file_t *file,
                               books_response_t *response, bool attachment)
{
    char resolved[PATH_MAX];
    if (!pathutil_resolve(root, file->path, resolved, sizeof(resolved))) {
        set_text_response(response, 404, "File not found.\n", NULL);
        return;
    }
    struct stat info;
    if (stat(resolved, &info) != 0 || !S_ISREG(info.st_mode)) {
        catalog_dirty = true;
        set_text_response(response, 404, "File not found.\n", NULL);
        return;
    }
    response_reset(response);
    set_reason_for_status(response, 200);
    response->kind = BOOKS_RESPONSE_FILE;
    copy_trunc(response->file_path, sizeof(response->file_path), resolved);
    if (attachment) {
        char safe[256];
        size_t w = 0;
        for (const char *p = file->name; *p && w + 1 < sizeof(safe); ++p) {
            unsigned char c = (unsigned char)*p;
            if (isalnum(c) || c == '.' || c == '-' || c == '_' || c == ' ')
                safe[w++] = (char)c;
            else
                safe[w++] = '_';
        }
        safe[w] = '\0';
        if (!safe[0])
            copy_trunc(safe, sizeof(safe), "book");
        snprintf(response->extra_headers, sizeof(response->extra_headers),
                 "Cache-Control: no-store\r\nContent-Disposition: attachment; filename=\"%s\"\r\n",
                 safe);
    } else {
        copy_trunc(response->extra_headers, sizeof(response->extra_headers),
                   "Cache-Control: no-store\r\n");
    }
}

static void fill_cover_response(const char *root, const book_t *book, books_response_t *response)
{
    const catalog_file_t *file = book_cover_file(book);
    if (!file) {
        set_text_response(response, 404, "Cover not found.\n", NULL);
        return;
    }
    char full[PATH_MAX];
    if (snprintf(full, sizeof(full), "%s%s", root, file->path) >= (int)sizeof(full)) {
        set_text_response(response, 404, "Cover not found.\n", NULL);
        return;
    }
    book_meta_t meta;
    memset(&meta, 0, sizeof(meta));
    meta.has_cover = true;
    copy_trunc(meta.cover_ref, sizeof(meta.cover_ref), book->cover_ref);
    copy_trunc(meta.cover_media, sizeof(meta.cover_media), book->cover_media);
    size_t length = 0;
    char media[40] = {0};
    unsigned char *bytes = book_meta_cover(full, file->format, &meta, &length, media, sizeof(media));
    if (!bytes || length == 0) {
        free(bytes);
        set_text_response(response, 404, "Cover not found.\n", NULL);
        return;
    }
    if (!media[0])
        copy_trunc(media, sizeof(media), "image/jpeg");
    set_buffer_response(response, 200, media, (char *)bytes, length);
}

/* ------------------------------------------------------------------ */
/* Catalog API                                                         */
/* ------------------------------------------------------------------ */

static bool parse_json_object(const char *body, size_t body_length, json_val *doc)
{
    memset(doc, 0, sizeof(*doc));
    if (!body || body_length == 0 || body_length > 64 * 1024)
        return false;
    char *copy = malloc(body_length + 1);
    if (!copy)
        return false;
    memcpy(copy, body, body_length);
    copy[body_length] = '\0';
    const char *end = json_value(doc, copy);
    bool ok = end != NULL && doc->type == JV_OBJ;
    free(copy);
    if (!ok)
        json_free(doc);
    return ok;
}

static bool json_string_field(const json_val *doc, const char *key, bool *present,
                              char *out, size_t out_size)
{
    *present = false;
    const json_val *value = json_get(doc, key);
    if (!value)
        return true;
    *present = true;
    if (value->type != JV_STR && value->type != JV_NULL)
        return false;
    const char *text = value->type == JV_STR ? value->str : "";
    if (strlen(text) >= out_size)
        return false;
    copy_trunc(out, out_size, text);
    return true;
}

static bool apply_book_edit(book_t *book, const json_val *doc, char *error, size_t error_size)
{
    const json_val *value = json_get(doc, "title");
    if (value) {
        if (value->type != JV_STR) {
            snprintf(error, error_size, "title must be a string");
            return false;
        }
        char title[BOOK_MAX_TITLE];
        if (strlen(value->str) >= sizeof(title)) {
            snprintf(error, error_size, "title is too long");
            return false;
        }
        copy_trunc(title, sizeof(title), value->str);
        trim_whitespace(title);
        if (!title[0]) {
            snprintf(error, error_size, "title cannot be empty");
            return false;
        }
        copy_trunc(book->title, sizeof(book->title), title);
        book->edit_title = true;
    }
    value = json_get(doc, "authors");
    if (value) {
        if (value->type != JV_ARR && value->type != JV_NULL) {
            snprintf(error, error_size, "authors must be an array");
            return false;
        }
        char authors[BOOK_MAX_AUTHORS][BOOK_MAX_AUTHOR];
        int count = 0;
        if (value->type == JV_ARR) {
            if (value->count > BOOK_MAX_AUTHORS) {
                snprintf(error, error_size, "too many authors");
                return false;
            }
            for (int i = 0; i < value->count; ++i) {
                const json_val *entry = &value->children[i];
                if (entry->type != JV_STR) {
                    snprintf(error, error_size, "authors must contain strings");
                    return false;
                }
                if (strlen(entry->str) >= BOOK_MAX_AUTHOR) {
                    snprintf(error, error_size, "author name is too long");
                    return false;
                }
                char author[BOOK_MAX_AUTHOR];
                copy_trunc(author, sizeof(author), entry->str);
                trim_whitespace(author);
                if (!author[0])
                    continue;
                bool duplicate = false;
                for (int a = 0; a < count; ++a)
                    if (!strcasecmp(authors[a], author))
                        duplicate = true;
                if (!duplicate)
                    copy_trunc(authors[count++], BOOK_MAX_AUTHOR, author);
            }
        }
        book->author_count = count;
        for (int a = 0; a < count; ++a)
            copy_trunc(book->authors[a], BOOK_MAX_AUTHOR, authors[a]);
        book->edit_authors = true;
    }
    bool present = false;
    char text[BOOK_MAX_DESCRIPTION];
    if (!json_string_field(doc, "series", &present, text, BOOK_MAX_SERIES)) {
        snprintf(error, error_size, "series is invalid or too long");
        return false;
    }
    if (present) {
        trim_whitespace(text);
        copy_trunc(book->series, sizeof(book->series), text);
        book->edit_series = true;
    }
    if (!json_string_field(doc, "language", &present, text, BOOK_MAX_LANGUAGE)) {
        snprintf(error, error_size, "language is invalid or too long");
        return false;
    }
    if (present) {
        trim_whitespace(text);
        copy_trunc(book->language, sizeof(book->language), text);
        book->edit_language = true;
    }
    if (!json_string_field(doc, "description", &present, text, BOOK_MAX_DESCRIPTION)) {
        snprintf(error, error_size, "description is invalid or too long");
        return false;
    }
    if (present) {
        copy_trunc(book->description, sizeof(book->description), text);
        book->edit_description = true;
    }
    value = json_get(doc, "seriesIndex");
    if (value) {
        if (value->type == JV_NULL) {
            book->has_series_index = false;
            book->edit_series_index = true;
        } else if (value->type == JV_NUM && isfinite(value->num) && value->num >= 0) {
            book->has_series_index = true;
            book->series_index = value->num;
            book->edit_series_index = true;
        } else {
            snprintf(error, error_size, "seriesIndex must be a non-negative number or null");
            return false;
        }
    }
    return true;
}

static const char *path_after(const char *vpath, const char *prefix)
{
    size_t len = strlen(prefix);
    if (strncmp(vpath, prefix, len) != 0)
        return NULL;
    return vpath + len;
}

static void book_json_response(int status, const book_t *book, books_response_t *response)
{
    strbuf sb = {0};
    sb_book_json(&sb, book);
    set_json_buffer_response(response, status, &sb);
}

static void handle_catalog_get(const char *root, const char *query, books_response_t *response)
{
    bool force = query_has_flag(query, "refresh");
    char error[128] = {0};
    if (!ensure_catalog_locked(root, strlen(root), force, error, sizeof(error))) {
        char message[160];
        snprintf(message, sizeof(message), "Cannot scan books: %s\n", error[0] ? error : "error");
        set_text_response(response, 500, message, NULL);
        return;
    }
    strbuf sb = {0};
    sb_string(&sb, "{\"root\":\"/\",\"folders\":[");
    for (int i = 0; i < catalog.folder_count; ++i) {
        if (i)
            sb_string(&sb, ",");
        sb_json_string(&sb, catalog.folders[i]);
    }
    sb_printf(&sb, "],\"revision\":%llu,\"truncated\":%s,\"books\":[",
              (unsigned long long)catalog.revision, catalog.truncated ? "true" : "false");
    for (int i = 0; i < catalog.book_count; ++i) {
        if (i)
            sb_string(&sb, ",");
        sb_book_json(&sb, &catalog.books[i]);
    }
    sb_string(&sb, "]}");
    set_json_buffer_response(response, 200, &sb);
}

static void handle_book_route(const char *root, const char *method, const char *rest,
                              const char *body, size_t body_length, bool head_only,
                              books_response_t *response)
{
    (void)head_only;
    if (!rest || !*rest) {
        set_text_response(response, 404, "Unknown books route.\n", NULL);
        return;
    }
    char id[BOOK_ID_LEN + 16];
    const char *slash = strchr(rest, '/');
    size_t id_len = slash ? (size_t)(slash - rest) : strlen(rest);
    if (id_len == 0 || id_len >= sizeof(id)) {
        set_text_response(response, 404, "Unknown book.\n", NULL);
        return;
    }
    memcpy(id, rest, id_len);
    id[id_len] = '\0';
    const char *action = slash ? slash + 1 : "";
    bool is_get = !strcmp(method, "GET") || !strcmp(method, "HEAD");
    if (!*action) {
        if (is_get) {
            const book_t *book = find_book(id);
            if (!book) {
                set_text_response(response, 404, "Unknown book.\n", NULL);
                return;
            }
            book_json_response(200, book, response);
            return;
        }
        if (!strcmp(method, "PUT")) {
            book_t *book = find_book_mut(id);
            if (!book) {
                set_text_response(response, 404, "Unknown book.\n", NULL);
                return;
            }
            json_val doc;
            if (!parse_json_object(body, body_length, &doc)) {
                set_text_response(response, 400, "Expected a JSON object.\n", NULL);
                return;
            }
            book_t updated = *book;
            char parse_error[96] = {0};
            if (!apply_book_edit(&updated, &doc, parse_error, sizeof(parse_error))) {
                json_free(&doc);
                char message[128];
                snprintf(message, sizeof(message), "%s.\n", parse_error[0] ? parse_error : "Invalid edit");
                set_text_response(response, 400, message, NULL);
                return;
            }
            json_free(&doc);
            *book = updated;
            if (!save_state_locked(root, NULL, NULL)) {
                catalog_invalidate_locked();
                set_text_response(response, 500, "Could not save book edits to the card.\n", NULL);
                return;
            }
            book = find_book_mut(id);
            if (!book) {
                set_text_response(response, 500, "Book disappeared after saving.\n", NULL);
                return;
            }
            book_json_response(200, book, response);
            return;
        }
        set_text_response(response, 405, "Use GET or PUT.\n", "Cache-Control: no-store\r\nAllow: GET, HEAD, PUT\r\n");
        return;
    }
    if (!strcmp(action, "cover")) {
        if (!is_get) {
            set_text_response(response, 405, "Use GET or HEAD.\n",
                              "Cache-Control: no-store\r\nAllow: GET, HEAD\r\n");
            return;
        }
        const book_t *book = find_book(id);
        if (!book) {
            set_text_response(response, 404, "Unknown book.\n", NULL);
            return;
        }
        fill_cover_response(root, book, response);
        return;
    }
    if (!strcmp(action, "attach") || !strcmp(action, "detach")) {
        if (strcmp(method, "POST") != 0) {
            set_text_response(response, 405, "Use POST.\n",
                              "Cache-Control: no-store\r\nAllow: POST\r\n");
            return;
        }
        if (!find_book(id)) {
            set_text_response(response, 404, "Unknown book.\n", NULL);
            return;
        }
        json_val doc;
        if (!parse_json_object(body, body_length, &doc)) {
            set_text_response(response, 400, "Expected a JSON object.\n", NULL);
            return;
        }
        bool present = false;
        char file_id[FILE_ID_LEN + 16] = {0};
        if (!json_string_field(&doc, "fileId", &present, file_id, sizeof(file_id)) ||
            !present || !file_id[0]) {
            json_free(&doc);
            set_text_response(response, 400, "Missing fileId.\n", NULL);
            return;
        }
        json_free(&doc);
        catalog_file_t *file = find_file_mut(file_id);
        if (!file) {
            set_text_response(response, 404, "Unknown file.\n", NULL);
            return;
        }
        if (!strcmp(action, "attach")) {
            if (!strcmp(file->book_id, id)) {
                const book_t *book = find_book(id);
                if (!book)
                    set_text_response(response, 404, "Unknown book.\n", NULL);
                else
                    book_json_response(200, book, response);
                return;
            }
            char override_path[PATH_MAX];
            copy_trunc(override_path, sizeof(override_path), file->path);
            if (!save_state_locked(root, override_path, id)) {
                set_text_response(response, 500, "Could not save grouping to the card.\n", NULL);
                return;
            }
            catalog_invalidate_locked();
            char error[128] = {0};
            if (!ensure_catalog_locked(root, strlen(root), false, error, sizeof(error))) {
                set_text_response(response, 500, "Could not rebuild the catalog.\n", NULL);
                return;
            }
            const book_t *target = find_book(id);
            if (!target) {
                set_text_response(response, 404, "Unknown book.\n", NULL);
                return;
            }
            book_json_response(200, target, response);
            return;
        }
        /* detach */
        const book_t *source = find_book(id);
        if (!source) {
            set_text_response(response, 404, "Unknown book.\n", NULL);
            return;
        }
        if (source->file_count <= 1) {
            set_text_response(response, 409, "Cannot detach the only file of a book.\n", NULL);
            return;
        }
        char seed[PATH_MAX + 32];
        snprintf(seed, sizeof(seed), "detach:%s", file->path);
        char new_id[BOOK_ID_LEN];
        make_id("bk-", seed, new_id, sizeof(new_id));
        if (find_book(new_id) && strcmp(new_id, id) != 0) {
            snprintf(seed, sizeof(seed), "detach-2:%s", file->path);
            make_id("bk-", seed, new_id, sizeof(new_id));
        }
        char override_path[PATH_MAX];
        copy_trunc(override_path, sizeof(override_path), file->path);
        if (!save_state_locked(root, override_path, new_id)) {
            set_text_response(response, 500, "Could not save grouping to the card.\n", NULL);
            return;
        }
        catalog_invalidate_locked();
        char error[128] = {0};
        if (!ensure_catalog_locked(root, strlen(root), false, error, sizeof(error))) {
            set_text_response(response, 500, "Could not rebuild the catalog.\n", NULL);
            return;
        }
        const book_t *updated = find_book(id);
        if (!updated) {
            set_text_response(response, 404, "Unknown book.\n", NULL);
            return;
        }
        book_json_response(200, updated, response);
        return;
    }
    set_text_response(response, 404, "Unknown books route.\n", NULL);
}

static void handle_file_download(const char *root, const char *method, const char *rest,
                                 bool head_only, books_response_t *response)
{
    (void)head_only;
    if (strcmp(method, "GET") != 0 && strcmp(method, "HEAD") != 0) {
        set_text_response(response, 405, "Use GET or HEAD.\n",
                          "Cache-Control: no-store\r\nAllow: GET, HEAD\r\n");
        return;
    }
    if (!rest || !*rest) {
        set_text_response(response, 404, "Unknown file.\n", NULL);
        return;
    }
    char id[FILE_ID_LEN + 16];
    const char *slash = strchr(rest, '/');
    size_t id_len = slash ? (size_t)(slash - rest) : strlen(rest);
    if (id_len == 0 || id_len >= sizeof(id) || (slash && strcmp(slash, "/download") != 0)) {
        set_text_response(response, 404, "Unknown file.\n", NULL);
        return;
    }
    memcpy(id, rest, id_len);
    id[id_len] = '\0';
    const catalog_file_t *file = find_file(id);
    if (!file) {
        set_text_response(response, 404, "Unknown file.\n", NULL);
        return;
    }
    fill_file_response(root, file, response, true);
}

void books_handle_api(const char *root, const char *method, const char *vpath,
                      const char *query, const char *body, size_t body_length,
                      bool head_only, books_response_t *response)
{
    if (!response)
        return;
    response_reset(response);
    pthread_mutex_lock(&books_lock);
    char error[128] = {0};
    if (!ensure_catalog_locked(root, root ? strlen(root) : 0, false, error, sizeof(error))) {
        char message[160];
        snprintf(message, sizeof(message), "Cannot scan books: %s\n", error[0] ? error : "error");
        set_text_response(response, 500, message, NULL);
        pthread_mutex_unlock(&books_lock);
        return;
    }
    if (!strcmp(vpath, "/api/books") || !strcmp(vpath, "/api/books/")) {
        if (!strcmp(method, "GET") || !strcmp(method, "HEAD")) {
            handle_catalog_get(root, query, response);
        } else {
            set_text_response(response, 405, "Use GET or HEAD.\n",
                              "Cache-Control: no-store\r\nAllow: GET, HEAD\r\n");
        }
        pthread_mutex_unlock(&books_lock);
        return;
    }
    const char *book_rest = path_after(vpath, "/api/books/book/");
    if (book_rest) {
        handle_book_route(root, method, book_rest, body, body_length, head_only, response);
        pthread_mutex_unlock(&books_lock);
        return;
    }
    const char *file_rest = path_after(vpath, "/api/books/files/");
    if (file_rest) {
        handle_file_download(root, method, file_rest, head_only, response);
        pthread_mutex_unlock(&books_lock);
        return;
    }
    set_text_response(response, 404, "Unknown books route.\n", NULL);
    pthread_mutex_unlock(&books_lock);
}

/* ------------------------------------------------------------------ */
/* OPDS 1.2 rendering                                                  */
/* ------------------------------------------------------------------ */

static void format_iso8601(uint64_t seconds, char *out, size_t out_size)
{
    time_t when = seconds > 0 ? (time_t)seconds : 0;
    struct tm tm_value;
    if (!gmtime_r(&when, &tm_value) ||
        !strftime(out, out_size, "%Y-%m-%dT%H:%M:%SZ", &tm_value))
        copy_trunc(out, out_size, "1970-01-01T00:00:00Z");
}

static void opds_link(strbuf *sb, const char *rel, const char *path, const char *name,
                      int page, const char *type, uint64_t length)
{
    sb_string(sb, "  <link rel=\"");
    sb_xml_escape(sb, rel);
    sb_string(sb, "\" href=\"");
    sb_xml_escape(sb, path);
    if (name) {
        sb_string(sb, "?name=");
        sb_url_encode(sb, name);
        if (page > 0)
            sb_printf(sb, "&amp;page=%d", page);
    } else if (page > 0) {
        sb_printf(sb, "?page=%d", page);
    }
    sb_string(sb, "\"");
    if (type) {
        sb_string(sb, " type=\"");
        sb_xml_escape(sb, type);
        sb_string(sb, "\"");
    }
    if (length > 0)
        sb_printf(sb, " length=\"%llu\"", (unsigned long long)length);
    sb_string(sb, "/>\n");
}

static const char *atom_nav_type = "application/atom+xml;profile=opds-catalog;kind=navigation";
static const char *atom_acq_type = "application/atom+xml;profile=opds-catalog;kind=acquisition";

static void opds_feed_start(strbuf *sb, const char *title, const char *id, uint64_t updated,
                            const char *kind_type, const char *self_base, const char *name,
                            int page, int total_pages, int total_items)
{
    sb_string(sb,
              "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
              "<feed xmlns=\"http://www.w3.org/2005/Atom\" "
              "xmlns:dc=\"http://purl.org/dc/terms/\" "
              "xmlns:opds=\"http://opds-spec.org/2010/catalog\">\n");
    sb_string(sb, "  <id>");
    sb_xml_escape(sb, id);
    sb_string(sb, "</id>\n  <title>");
    sb_xml_escape(sb, title);
    sb_string(sb, "</title>\n  <updated>");
    char when[32];
    format_iso8601(updated, when, sizeof(when));
    sb_string(sb, when);
    sb_string(sb, "</updated>\n  <author><name>FiiO Host</name></author>\n");
    opds_link(sb, "self", self_base, name, page > 0 ? page : 0, kind_type, 0);
    opds_link(sb, "start", "/opds/", NULL, 0, atom_nav_type, 0);
    if (total_pages > 0) {
        int first = 1;
        int last = total_pages;
        if (page > 1)
            opds_link(sb, "previous", self_base, name, page - 1, kind_type, 0);
        if (page < last)
            opds_link(sb, "next", self_base, name, page + 1, kind_type, 0);
        opds_link(sb, "first", self_base, name, first, kind_type, 0);
        opds_link(sb, "last", self_base, name, last, kind_type, 0);
    }
    (void)total_items;
}

static void opds_feed_end(strbuf *sb)
{
    sb_string(sb, "</feed>\n");
}

static void opds_nav_entry(strbuf *sb, const char *title, const char *id, uint64_t updated,
                           const char *href_path, const char *name, int page,
                           const char *entry_type)
{
    char when[32];
    format_iso8601(updated, when, sizeof(when));
    sb_string(sb, "  <entry>\n    <title>");
    sb_xml_escape(sb, title);
    sb_string(sb, "</title>\n    <id>");
    sb_xml_escape(sb, id);
    sb_string(sb, "</id>\n    <updated>");
    sb_string(sb, when);
    sb_string(sb, "</updated>\n");
    opds_link(sb, "subsection", href_path, name, page, entry_type, 0);
    sb_string(sb, "  </entry>\n");
}

static void opds_book_entry(strbuf *sb, const book_t *book)
{
    char when[32];
    format_iso8601(book->updated_at, when, sizeof(when));
    sb_string(sb, "  <entry>\n    <title>");
    sb_xml_escape(sb, book->title);
    sb_string(sb, "</title>\n    <id>urn:fiio-disc-host:book:");
    sb_xml_escape(sb, book->id);
    sb_string(sb, "</id>\n    <updated>");
    sb_string(sb, when);
    sb_string(sb, "</updated>\n");
    for (int a = 0; a < book->author_count; ++a) {
        sb_string(sb, "    <author><name>");
        sb_xml_escape(sb, book->authors[a]);
        sb_string(sb, "</name></author>\n");
    }
    if (book->language[0]) {
        sb_string(sb, "    <dc:language>");
        sb_xml_escape(sb, book->language);
        sb_string(sb, "</dc:language>\n");
    }
    if (book->series[0]) {
        sb_string(sb, "    <category term=\"");
        sb_xml_escape(sb, book->series);
        sb_string(sb, "\" label=\"");
        sb_xml_escape(sb, book->series);
        if (book->has_series_index)
            sb_printf(sb, " #%.17g", book->series_index);
        sb_string(sb, "\"/>\n");
    }
    if (book->description[0]) {
        sb_string(sb, "    <summary>");
        sb_xml_escape(sb, book->description);
        sb_string(sb, "</summary>\n");
    }
    if (book->has_cover) {
        const catalog_file_t *cover_file = book_cover_file(book);
        const char *media = book->cover_media[0] ? book->cover_media : "image/jpeg";
        (void)cover_file;
        char href[128];
        snprintf(href, sizeof(href), "/opds/cover/%s", book->id);
        sb_string(sb, "    <link rel=\"http://opds-spec.org/image\" href=\"");
        sb_xml_escape(sb, href);
        sb_string(sb, "\" type=\"");
        sb_xml_escape(sb, media);
        sb_string(sb, "\"/>\n");
        sb_string(sb, "    <link rel=\"http://opds-spec.org/image/thumbnail\" href=\"");
        sb_xml_escape(sb, href);
        sb_string(sb, "\" type=\"");
        sb_xml_escape(sb, media);
        sb_string(sb, "\"/>\n");
    }
    for (int j = book->file_start; j < book->file_start + book->file_count; ++j) {
        const catalog_file_t *file = &catalog.files[j];
        char href[128];
        snprintf(href, sizeof(href), "/opds/download/%s", file->id);
        sb_string(sb, "    <link rel=\"http://opds-spec.org/acquisition\" href=\"");
        sb_xml_escape(sb, href);
        sb_string(sb, "\" type=\"");
        sb_xml_escape(sb, file->media_type);
        sb_printf(sb, "\" length=\"%llu\" title=\"", (unsigned long long)file->size);
        sb_xml_escape(sb, file->format);
        sb_string(sb, "\"/>\n");
    }
    sb_string(sb, "  </entry>\n");
}

static int opds_book_order_compare(const book_t *a, const book_t *b)
{
    int result = strcasecmp(a->title, b->title);
    if (result)
        return result;
    return strcmp(a->id, b->id);
}

/* Stable insertion sort for book indices. */
static void sort_book_indices(int *order, int count)
{
    for (int i = 1; i < count; ++i) {
        int value = order[i];
        const book_t *book = &catalog.books[value];
        int j = i - 1;
        while (j >= 0 && opds_book_order_compare(&catalog.books[order[j]], book) > 0) {
            order[j + 1] = order[j];
            --j;
        }
        order[j + 1] = value;
    }
}

static int cmp_string_ci(const void *left, const void *right)
{
    const char *a = *(const char *const *)left;
    const char *b = *(const char *const *)right;
    int result = strcasecmp(a, b);
    return result ? result : strcmp(a, b);
}

static int collect_unique_strings(const char *field, const char ***names_out)
{
    int capacity = catalog.book_count * BOOK_MAX_AUTHORS + 1;
    if (capacity < 1)
        capacity = 1;
    const char **names = calloc((size_t)capacity, sizeof(*names));
    if (!names) {
        *names_out = NULL;
        return 0;
    }
    int count = 0;
    for (int i = 0; i < catalog.book_count; ++i) {
        const book_t *book = &catalog.books[i];
        if (!strcmp(field, "series")) {
            if (book->series[0] && count < capacity)
                names[count++] = book->series;
        } else {
            for (int a = 0; a < book->author_count && count < capacity; ++a)
                names[count++] = book->authors[a];
        }
    }
    qsort(names, (size_t)count, sizeof(*names), cmp_string_ci);
    int unique = 0;
    for (int i = 0; i < count; ++i) {
        if (unique > 0 && !strcmp(names[unique - 1], names[i]))
            continue;
        names[unique++] = names[i];
    }
    if (unique == 0) {
        free(names);
        *names_out = NULL;
        return 0;
    }
    *names_out = names;
    return unique;
}

static int count_books_with_author(const char *name)
{
    int count = 0;
    for (int i = 0; i < catalog.book_count; ++i) {
        const book_t *book = &catalog.books[i];
        for (int a = 0; a < book->author_count; ++a)
            if (!strcmp(book->authors[a], name)) {
                ++count;
                break;
            }
    }
    return count;
}

static int count_books_with_series(const char *name)
{
    int count = 0;
    for (int i = 0; i < catalog.book_count; ++i)
        if (!strcmp(catalog.books[i].series, name))
            ++count;
    return count;
}

static int pagination_last_page(int total)
{
    if (total <= 0)
        return 1;
    return (total + BOOKS_PAGE_SIZE - 1) / BOOKS_PAGE_SIZE;
}

static void opds_root_feed(strbuf *sb)
{
    opds_feed_start(sb, "Books", "urn:fiio-disc-host:opds:root", catalog.updated_at,
                    atom_nav_type, "/opds/", NULL, 0, 0, 0);
    opds_nav_entry(sb, "All books", "urn:fiio-disc-host:opds:all", catalog.updated_at,
                   "/opds/all", NULL, 1, atom_acq_type);
    opds_nav_entry(sb, "Authors", "urn:fiio-disc-host:opds:authors", catalog.updated_at,
                   "/opds/authors", NULL, 1, atom_nav_type);
    opds_nav_entry(sb, "Series", "urn:fiio-disc-host:opds:series", catalog.updated_at,
                   "/opds/series", NULL, 1, atom_nav_type);
    opds_feed_end(sb);
}

static void opds_all_feed(strbuf *sb, int page)
{
    int *order = NULL;
    if (catalog.book_count > 0) {
        order = malloc((size_t)catalog.book_count * sizeof(*order));
        if (!order)
            return;
        for (int i = 0; i < catalog.book_count; ++i)
            order[i] = i;
        sort_book_indices(order, catalog.book_count);
    }
    int total = catalog.book_count;
    int last = pagination_last_page(total);
    int start = (page - 1) * BOOKS_PAGE_SIZE;
    char title[64];
    if (page > 1)
        snprintf(title, sizeof(title), "All books (page %d)", page);
    else
        copy_trunc(title, sizeof(title), "All books");
    opds_feed_start(sb, title, "urn:fiio-disc-host:opds:all", catalog.updated_at,
                    atom_acq_type, "/opds/all", NULL, page, last, total);
    if (order) {
        for (int i = start; i < total && i < start + BOOKS_PAGE_SIZE; ++i)
            if (i >= 0)
                opds_book_entry(sb, &catalog.books[order[i]]);
        free(order);
    }
    opds_feed_end(sb);
}

static void opds_named_nav_feed(strbuf *sb, const char *field, const char *feed_title,
                                const char *feed_id, const char *base_path,
                                const char *entry_path, const char *entry_prefix, int page)
{
    const char **names = NULL;
    int total = collect_unique_strings(field, &names);
    int last = pagination_last_page(total);
    int start = (page - 1) * BOOKS_PAGE_SIZE;
    char title[96];
    if (page > 1)
        snprintf(title, sizeof(title), "%s (page %d)", feed_title, page);
    else
        copy_trunc(title, sizeof(title), feed_title);
    opds_feed_start(sb, title, feed_id, catalog.updated_at, atom_nav_type,
                    base_path, NULL, page, last, total);
    for (int i = start; i < total && i < start + BOOKS_PAGE_SIZE; ++i) {
        int count = !strcmp(field, "series") ? count_books_with_series(names[i])
                                             : count_books_with_author(names[i]);
        char entry_id[256];
        char seed[512];
        snprintf(seed, sizeof(seed), "%s:%s", entry_prefix, names[i]);
        snprintf(entry_id, sizeof(entry_id), "urn:fiio-disc-host:%s:%016llx",
                 entry_prefix, (unsigned long long)fnv1a64(seed));
        /* Entry id and subsection link are written directly: the link target
         * is the named acquisition feed, the visible title is the name. */
        char when[32];
        format_iso8601(catalog.updated_at, when, sizeof(when));
        sb_string(sb, "  <entry>\n    <title>");
        sb_xml_escape(sb, names[i]);
        sb_string(sb, "</title>\n    <id>");
        sb_xml_escape(sb, entry_id);
        sb_string(sb, "</id>\n    <updated>");
        sb_string(sb, when);
        sb_string(sb, "</updated>\n    <content type=\"text\">");
        sb_printf(sb, "%d book%s", count, count == 1 ? "" : "s");
        sb_string(sb, "</content>\n");
        opds_link(sb, "subsection", entry_path, names[i], 1, atom_acq_type, 0);
        sb_string(sb, "  </entry>\n");
    }
    free(names);
    opds_feed_end(sb);
}

static void opds_author_feed(strbuf *sb, const char *name, int page)
{
    int *order = malloc((size_t)(catalog.book_count ? catalog.book_count : 1) * sizeof(*order));
    if (!order)
        return;
    int total = 0;
    for (int i = 0; i < catalog.book_count; ++i) {
        const book_t *book = &catalog.books[i];
        bool matches = false;
        for (int a = 0; a < book->author_count; ++a)
            if (!strcmp(book->authors[a], name)) {
                matches = true;
                break;
            }
        if (matches)
            order[total++] = i;
    }
    sort_book_indices(order, total);
    int last = pagination_last_page(total);
    int start = (page - 1) * BOOKS_PAGE_SIZE;
    char title[600];
    snprintf(title, sizeof(title), "Books by %s", name);
    char id[256];
    snprintf(id, sizeof(id), "urn:fiio-disc-host:author:%016llx",
             (unsigned long long)fnv1a64(name));
    opds_feed_start(sb, title, id, catalog.updated_at, atom_acq_type,
                    "/opds/author", name, page, last, total);
    for (int i = start; i < total && i < start + BOOKS_PAGE_SIZE; ++i)
        opds_book_entry(sb, &catalog.books[order[i]]);
    free(order);
    opds_feed_end(sb);
}

static void opds_series_feed(strbuf *sb, const char *name, int page)
{
    int *order = malloc((size_t)(catalog.book_count ? catalog.book_count : 1) * sizeof(*order));
    if (!order)
        return;
    int total = 0;
    for (int i = 0; i < catalog.book_count; ++i)
        if (!strcmp(catalog.books[i].series, name))
            order[total++] = i;
    sort_book_indices(order, total);
    int last = pagination_last_page(total);
    int start = (page - 1) * BOOKS_PAGE_SIZE;
    char title[600];
    snprintf(title, sizeof(title), "Series: %s", name);
    char id[256];
    snprintf(id, sizeof(id), "urn:fiio-disc-host:series:%016llx",
             (unsigned long long)fnv1a64(name));
    opds_feed_start(sb, title, id, catalog.updated_at, atom_acq_type,
                    "/opds/series-books", name, page, last, total);
    for (int i = start; i < total && i < start + BOOKS_PAGE_SIZE; ++i)
        opds_book_entry(sb, &catalog.books[order[i]]);
    free(order);
    opds_feed_end(sb);
}

static void opds_send_buffer(books_response_t *response, strbuf *sb, bool acquisition)
{
    response_reset(response);
    set_reason_for_status(response, 200);
    response->kind = BOOKS_RESPONSE_BUFFER;
    copy_trunc(response->content_type, sizeof(response->content_type),
               acquisition
                   ? "application/atom+xml;profile=opds-catalog;kind=acquisition; charset=utf-8"
                   : "application/atom+xml;profile=opds-catalog;kind=navigation; charset=utf-8");
    copy_trunc(response->extra_headers, sizeof(response->extra_headers),
               "Cache-Control: no-store\r\n");
    if (sb->failed || !sb->data) {
        free(sb->data);
        set_text_response(response, 500, "Out of memory.\n", NULL);
        return;
    }
    response->data = sb->data;
    response->length = sb->length;
    sb->data = NULL;
}

void books_handle_opds(const char *root, const char *method, const char *vpath,
                       const char *query, bool head_only, books_response_t *response)
{
    (void)head_only;
    if (!response)
        return;
    response_reset(response);
    if (strcmp(method, "GET") != 0 && strcmp(method, "HEAD") != 0) {
        set_text_response(response, 405, "OPDS routes are read-only.\n",
                          "Cache-Control: no-store\r\nAllow: GET, HEAD\r\n");
        return;
    }
    pthread_mutex_lock(&books_lock);
    char error[128] = {0};
    if (!ensure_catalog_locked(root, root ? strlen(root) : 0, false, error, sizeof(error))) {
        char message[160];
        snprintf(message, sizeof(message), "Cannot scan books: %s\n", error[0] ? error : "error");
        set_text_response(response, 500, message, NULL);
        pthread_mutex_unlock(&books_lock);
        return;
    }
    if (!strcmp(vpath, "/opds") || !strcmp(vpath, "/opds/")) {
        strbuf sb = {0};
        opds_root_feed(&sb);
        opds_send_buffer(response, &sb, false);
        pthread_mutex_unlock(&books_lock);
        return;
    }
    if (!strcmp(vpath, "/opds/all")) {
        int page = 1;
        if (!parse_page(query, &page)) {
            set_text_response(response, 400, "Invalid page parameter.\n", NULL);
            pthread_mutex_unlock(&books_lock);
            return;
        }
        strbuf sb = {0};
        opds_all_feed(&sb, page);
        opds_send_buffer(response, &sb, true);
        pthread_mutex_unlock(&books_lock);
        return;
    }
    if (!strcmp(vpath, "/opds/authors")) {
        int page = 1;
        if (!parse_page(query, &page)) {
            set_text_response(response, 400, "Invalid page parameter.\n", NULL);
            pthread_mutex_unlock(&books_lock);
            return;
        }
        strbuf sb = {0};
        opds_named_nav_feed(&sb, "authors", "Authors", "urn:fiio-disc-host:opds:authors",
                            "/opds/authors", "/opds/author", "author", page);
        opds_send_buffer(response, &sb, false);
        pthread_mutex_unlock(&books_lock);
        return;
    }
    if (!strcmp(vpath, "/opds/series")) {
        int page = 1;
        if (!parse_page(query, &page)) {
            set_text_response(response, 400, "Invalid page parameter.\n", NULL);
            pthread_mutex_unlock(&books_lock);
            return;
        }
        strbuf sb = {0};
        opds_named_nav_feed(&sb, "series", "Series", "urn:fiio-disc-host:opds:series",
                            "/opds/series", "/opds/series-books", "series", page);
        opds_send_buffer(response, &sb, false);
        pthread_mutex_unlock(&books_lock);
        return;
    }
    if (!strcmp(vpath, "/opds/author") || !strcmp(vpath, "/opds/series-books")) {
        char name[512];
        if (!query_param(query, "name", name, sizeof(name)) || !name[0]) {
            set_text_response(response, 400, "Missing name parameter.\n", NULL);
            pthread_mutex_unlock(&books_lock);
            return;
        }
        int page = 1;
        if (!parse_page(query, &page)) {
            set_text_response(response, 400, "Invalid page parameter.\n", NULL);
            pthread_mutex_unlock(&books_lock);
            return;
        }
        strbuf sb = {0};
        if (!strcmp(vpath, "/opds/author"))
            opds_author_feed(&sb, name, page);
        else
            opds_series_feed(&sb, name, page);
        opds_send_buffer(response, &sb, true);
        pthread_mutex_unlock(&books_lock);
        return;
    }
    const char *cover_id = path_after(vpath, "/opds/cover/");
    if (cover_id && *cover_id && !strchr(cover_id, '/')) {
        const book_t *book = find_book(cover_id);
        if (!book) {
            set_text_response(response, 404, "Cover not found.\n", NULL);
        } else {
            fill_cover_response(root, book, response);
        }
        pthread_mutex_unlock(&books_lock);
        return;
    }
    const char *download_id = path_after(vpath, "/opds/download/");
    if (download_id && *download_id && !strchr(download_id, '/')) {
        const catalog_file_t *file = find_file(download_id);
        if (!file) {
            set_text_response(response, 404, "File not found.\n", NULL);
        } else {
            fill_file_response(root, file, response, true);
        }
        pthread_mutex_unlock(&books_lock);
        return;
    }
    set_text_response(response, 404, "Unknown OPDS route.\n", NULL);
    pthread_mutex_unlock(&books_lock);
}
