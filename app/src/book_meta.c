#include "book_meta.h"

#include "book_archive.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#define XML_MAX_ATTRS 16
#define XML_NAME_SIZE 64
#define XML_ATTR_VALUE 512
#define CONTAINER_MAX (64 * 1024)
#define OPF_MAX (768 * 1024)
#define FB2_META_MAX (2 * 1024 * 1024)
#define FB2_COVER_MAX (8 * 1024 * 1024)
#define COVER_MAX (4 * 1024 * 1024)
#define MANIFEST_MAX 256

typedef struct {
    char name[64];
    char value[XML_ATTR_VALUE];
} xml_attr;

typedef enum {
    XML_EVENT_START,
    XML_EVENT_END,
    XML_EVENT_TEXT,
    XML_EVENT_DONE,
} xml_event_kind;

typedef struct {
    xml_event_kind kind;
    char name[XML_NAME_SIZE];
    char qname[96];
    xml_attr attrs[XML_MAX_ATTRS];
    int attr_count;
    bool self_closing;
    const char *text;
    size_t text_len;
} xml_event;

typedef struct {
    const char *data;
    size_t len;
    size_t pos;
} xml_reader;

static void xml_reader_init(xml_reader *reader, const char *data, size_t len)
{
    reader->data = data;
    reader->len = len;
    reader->pos = 0;
}

static void copy_local_name(const char *start, size_t length, char *out, size_t out_size)
{
    if (!out_size)
        return;
    const char *colon = NULL;
    for (size_t i = 0; i < length; ++i)
        if (start[i] == ':')
            colon = start + i;
    const char *local = colon ? colon + 1 : start;
    size_t local_len = (size_t)((start + length) - local);
    if (local_len >= out_size)
        local_len = out_size - 1;
    for (size_t i = 0; i < local_len; ++i) {
        unsigned char c = (unsigned char)local[i];
        out[i] = (char)tolower(c);
    }
    out[local_len] = '\0';
}

static size_t append_codepoint(char *out, size_t used, size_t cap, unsigned cp)
{
    unsigned char enc[4];
    int n = 0;
    if (cp < 0x80) {
        enc[n++] = (unsigned char)cp;
    } else if (cp < 0x800) {
        enc[n++] = (unsigned char)(0xC0 | (cp >> 6));
        enc[n++] = (unsigned char)(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
        enc[n++] = (unsigned char)(0xE0 | (cp >> 12));
        enc[n++] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
        enc[n++] = (unsigned char)(0x80 | (cp & 0x3F));
    } else if (cp <= 0x10FFFF) {
        enc[n++] = (unsigned char)(0xF0 | (cp >> 18));
        enc[n++] = (unsigned char)(0x80 | ((cp >> 12) & 0x3F));
        enc[n++] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
        enc[n++] = (unsigned char)(0x80 | (cp & 0x3F));
    } else {
        enc[n++] = '?';
    }
    for (int i = 0; i < n; ++i)
        if (used + 1 < cap)
            out[used++] = (char)enc[i];
    return used;
}

/* Appends entity-decoded text, optionally collapsing whitespace runs. */
static size_t append_decoded(char *out, size_t used, size_t cap,
                             const char *in, size_t len, bool collapse)
{
    size_t i = 0;
    while (i < len && used + 1 < cap) {
        unsigned char c = (unsigned char)in[i];
        if (c == '&') {
            size_t semi = i + 1;
            while (semi < len && semi - i < 12 && in[semi] != ';' && in[semi] != '&')
                ++semi;
            if (semi < len && in[semi] == ';' && semi > i + 1) {
                size_t name_len = semi - i - 1;
                const char *name = in + i + 1;
                unsigned cp = 0;
                bool ok = true;
                if (name_len >= 2 && name[0] == '#') {
                    char number[16];
                    size_t digits = name_len - 1;
                    if (digits >= sizeof(number))
                        ok = false;
                    else {
                        memcpy(number, name + 1, digits);
                        number[digits] = '\0';
                        char *end = NULL;
                        if (number[0] == 'x' || number[0] == 'X')
                            cp = (unsigned)strtoul(number + 1, &end, 16);
                        else
                            cp = (unsigned)strtoul(number, &end, 10);
                        if (!end || *end || cp == 0 || cp > 0x10FFFF)
                            ok = false;
                    }
                } else if (name_len == 3 && !strncasecmp(name, "amp", 3)) {
                    cp = '&';
                } else if (name_len == 2 && !strncasecmp(name, "lt", 2)) {
                    cp = '<';
                } else if (name_len == 2 && !strncasecmp(name, "gt", 2)) {
                    cp = '>';
                } else if (name_len == 4 && !strncasecmp(name, "quot", 4)) {
                    cp = '"';
                } else if (name_len == 4 && !strncasecmp(name, "apos", 4)) {
                    cp = '\'';
                } else if (name_len == 4 && !strncasecmp(name, "nbsp", 4)) {
                    cp = ' ';
                } else {
                    ok = false;
                }
                if (ok) {
                    if (collapse && cp == ' ') {
                        if (used > 0 && out[used - 1] != ' ')
                            out[used++] = ' ';
                    } else {
                        used = append_codepoint(out, used, cap, cp);
                    }
                    i = semi + 1;
                    continue;
                }
            }
        }
        if (collapse && (c == '\t' || c == '\n' || c == '\r' || c == ' ' || c == '\f' || c == '\v')) {
            if (used > 0 && out[used - 1] != ' ')
                out[used++] = ' ';
            ++i;
            continue;
        }
        if (c < 0x20) {
            ++i;
            continue;
        }
        out[used++] = (char)c;
        ++i;
    }
    return used;
}

static void decode_into(const char *in, size_t len, char *out, size_t out_size)
{
    size_t used = append_decoded(out, 0, out_size, in, len, false);
    out[used] = '\0';
}

static void trim_in_place(char *text)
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

static void utf8_clean(char *text)
{
    unsigned char *p = (unsigned char *)text;
    unsigned char *w = p;
    unsigned char *end = p + strlen(text);
    while (p < end) {
        unsigned char c = *p;
        if (c < 0x80) {
            if (c >= 0x20 || c == '\n' || c == '\t')
                *w++ = c;
            ++p;
            continue;
        }
        int extra = 0;
        if ((c & 0xE0) == 0xC0)
            extra = 1;
        else if ((c & 0xF0) == 0xE0)
            extra = 2;
        else if ((c & 0xF8) == 0xF0)
            extra = 3;
        else {
            *w++ = '?';
            ++p;
            continue;
        }
        bool valid = p + extra < end;
        for (int i = 0; i < extra && valid; ++i)
            if ((p[i + 1] & 0xC0) != 0x80)
                valid = false;
        if (!valid) {
            *w++ = '?';
            ++p;
            continue;
        }
        for (int i = 0; i <= extra; ++i)
            *w++ = *p++;
    }
    *w = '\0';
}

static void xml_skip_to(xml_reader *reader, const char *needle)
{
    size_t nlen = strlen(needle);
    while (reader->pos + nlen <= reader->len) {
        if (memcmp(reader->data + reader->pos, needle, nlen) == 0) {
            reader->pos += nlen;
            return;
        }
        ++reader->pos;
    }
    reader->pos = reader->len;
}

static bool xml_next(xml_reader *reader, xml_event *event)
{
    memset(event, 0, sizeof(*event));
    while (reader->pos < reader->len) {
        if (reader->data[reader->pos] != '<') {
            size_t start = reader->pos;
            while (reader->pos < reader->len && reader->data[reader->pos] != '<')
                ++reader->pos;
            event->kind = XML_EVENT_TEXT;
            event->text = reader->data + start;
            event->text_len = reader->pos - start;
            return true;
        }
        if (reader->pos + 3 < reader->len &&
            memcmp(reader->data + reader->pos, "<!--", 4) == 0) {
            reader->pos += 4;
            xml_skip_to(reader, "-->");
            continue;
        }
        if (reader->pos + 8 < reader->len &&
            memcmp(reader->data + reader->pos, "<![CDATA[", 9) == 0) {
            reader->pos += 9;
            size_t start = reader->pos;
            while (reader->pos + 2 < reader->len &&
                   memcmp(reader->data + reader->pos, "]]>", 3) != 0)
                ++reader->pos;
            event->kind = XML_EVENT_TEXT;
            event->text = reader->data + start;
            event->text_len = reader->pos - start;
            if (reader->pos + 2 < reader->len)
                reader->pos += 3;
            return true;
        }
        if (reader->pos + 1 < reader->len && reader->data[reader->pos + 1] == '?') {
            reader->pos += 2;
            xml_skip_to(reader, "?>");
            continue;
        }
        if (reader->pos + 1 < reader->len && reader->data[reader->pos + 1] == '!') {
            reader->pos += 2;
            xml_skip_to(reader, ">");
            continue;
        }
        if (reader->pos + 1 < reader->len && reader->data[reader->pos + 1] == '/') {
            reader->pos += 2;
            while (reader->pos < reader->len && isspace((unsigned char)reader->data[reader->pos]))
                ++reader->pos;
            size_t start = reader->pos;
            while (reader->pos < reader->len && reader->data[reader->pos] != '>' &&
                   !isspace((unsigned char)reader->data[reader->pos]))
                ++reader->pos;
            size_t length = reader->pos - start;
            if (length >= sizeof(event->qname))
                length = sizeof(event->qname) - 1;
            memcpy(event->qname, reader->data + start, length);
            event->qname[length] = '\0';
            copy_local_name(reader->data + start, length, event->name, sizeof(event->name));
            while (reader->pos < reader->len && reader->data[reader->pos] != '>')
                ++reader->pos;
            if (reader->pos < reader->len)
                ++reader->pos;
            event->kind = XML_EVENT_END;
            return true;
        }
        /* Start tag. */
        ++reader->pos;
        while (reader->pos < reader->len && isspace((unsigned char)reader->data[reader->pos]))
            ++reader->pos;
        size_t start = reader->pos;
        while (reader->pos < reader->len && !isspace((unsigned char)reader->data[reader->pos]) &&
               reader->data[reader->pos] != '>' && reader->data[reader->pos] != '/')
            ++reader->pos;
        size_t length = reader->pos - start;
        if (length == 0) {
            continue;
        }
        size_t qlen = length >= sizeof(event->qname) ? sizeof(event->qname) - 1 : length;
        memcpy(event->qname, reader->data + start, qlen);
        event->qname[qlen] = '\0';
        copy_local_name(reader->data + start, length, event->name, sizeof(event->name));
        event->kind = XML_EVENT_START;
        for (;;) {
            while (reader->pos < reader->len &&
                   isspace((unsigned char)reader->data[reader->pos]))
                ++reader->pos;
            if (reader->pos >= reader->len)
                break;
            char c = reader->data[reader->pos];
            if (c == '>') {
                ++reader->pos;
                break;
            }
            if (c == '/') {
                ++reader->pos;
                if (reader->pos < reader->len && reader->data[reader->pos] == '>') {
                    reader->pos++;
                    event->self_closing = true;
                    break;
                }
                continue;
            }
            size_t astart = reader->pos;
            while (reader->pos < reader->len &&
                   !isspace((unsigned char)reader->data[reader->pos]) &&
                   reader->data[reader->pos] != '=' && reader->data[reader->pos] != '>' &&
                   reader->data[reader->pos] != '/')
                ++reader->pos;
            size_t alen = reader->pos - astart;
            if (!alen) {
                ++reader->pos;
                continue;
            }
            while (reader->pos < reader->len &&
                   isspace((unsigned char)reader->data[reader->pos]))
                ++reader->pos;
            if (reader->pos >= reader->len || reader->data[reader->pos] != '=') {
                if (reader->pos < reader->len && reader->data[reader->pos] != '>')
                    ++reader->pos;
                continue;
            }
            ++reader->pos;
            while (reader->pos < reader->len &&
                   isspace((unsigned char)reader->data[reader->pos]))
                ++reader->pos;
            size_t vstart = 0, vlen = 0;
            char quote = 0;
            if (reader->pos < reader->len &&
                (reader->data[reader->pos] == '"' || reader->data[reader->pos] == '\'')) {
                quote = reader->data[reader->pos++];
                vstart = reader->pos;
                while (reader->pos < reader->len && reader->data[reader->pos] != quote)
                    ++reader->pos;
                vlen = reader->pos - vstart;
                if (reader->pos < reader->len)
                    ++reader->pos;
            } else {
                vstart = reader->pos;
                while (reader->pos < reader->len &&
                       !isspace((unsigned char)reader->data[reader->pos]) &&
                       reader->data[reader->pos] != '>')
                    ++reader->pos;
                vlen = reader->pos - vstart;
            }
            if (event->attr_count < XML_MAX_ATTRS) {
                xml_attr *attr = &event->attrs[event->attr_count++];
                size_t nlen = alen >= sizeof(attr->name) ? sizeof(attr->name) - 1 : alen;
                memcpy(attr->name, reader->data + astart, nlen);
                attr->name[nlen] = '\0';
                decode_into(reader->data + vstart, vlen, attr->value, sizeof(attr->value));
            }
        }
        return true;
    }
    event->kind = XML_EVENT_DONE;
    return false;
}

static const char *attr_local(const xml_attr *attr, const char *local)
{
    const char *colon = strrchr(attr->name, ':');
    const char *name = colon ? colon + 1 : attr->name;
    return strcasecmp(name, local) == 0 ? attr->value : NULL;
}

static const char *event_attr(const xml_event *event, const char *local)
{
    for (int i = 0; i < event->attr_count; ++i) {
        const char *value = attr_local(&event->attrs[i], local);
        if (value)
            return value;
    }
    return NULL;
}

static bool event_is(const xml_event *event, const char *name)
{
    return event->kind != XML_EVENT_TEXT && strcasecmp(event->name, name) == 0;
}

/* ----------------------------- metadata capture ------------------------- */

typedef struct {
    bool active;
    char tag[64];
    char buffer[BOOK_MAX_DESCRIPTION];
    size_t used;
    int depth;
    int mode;
    char property[64];
    char refines[96];
} xml_capture;

static void capture_start(xml_capture *capture, const char *tag, int mode,
                          const char *property, const char *refines)
{
    capture->active = true;
    snprintf(capture->tag, sizeof(capture->tag), "%s", tag);
    capture->buffer[0] = '\0';
    capture->used = 0;
    capture->depth = 1;
    capture->mode = mode;
    snprintf(capture->property, sizeof(capture->property), "%s", property ? property : "");
    snprintf(capture->refines, sizeof(capture->refines), "%s", refines ? refines : "");
}

static bool capture_feed(xml_capture *capture, const xml_event *event)
{
    if (!capture->active)
        return false;
    if (event->kind == XML_EVENT_START && !event->self_closing) {
        ++capture->depth;
        return false;
    }
    if (event->kind == XML_EVENT_TEXT) {
        capture->used = append_decoded(capture->buffer, capture->used, sizeof(capture->buffer) - 1,
                                       event->text, event->text_len, true);
        capture->buffer[capture->used] = '\0';
        return false;
    }
    if (event->kind == XML_EVENT_END) {
        --capture->depth;
        if (capture->depth <= 0) {
            capture->active = false;
            trim_in_place(capture->buffer);
            utf8_clean(capture->buffer);
            return true;
        }
    }
    return false;
}

static void copy_text(char *dst, size_t dst_size, const char *src)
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
    trim_in_place(dst);
    utf8_clean(dst);
}

static void add_author(book_meta_t *meta, const char *author)
{
    char clean[BOOK_MAX_AUTHOR];
    copy_text(clean, sizeof(clean), author);
    if (!clean[0] || meta->author_count >= BOOK_MAX_AUTHORS)
        return;
    for (int i = 0; i < meta->author_count; ++i)
        if (!strcasecmp(meta->authors[i], clean))
            return;
    snprintf(meta->authors[meta->author_count++], BOOK_MAX_AUTHOR, "%s", clean);
}

static bool parse_double_value(const char *text, double *out)
{
    if (!text || !*text)
        return false;
    char *end = NULL;
    double value = strtod(text, &end);
    if (end == text || !isfinite(value))
        return false;
    while (end && *end && isspace((unsigned char)*end))
        ++end;
    if (end && *end)
        return false;
    *out = value;
    return true;
}

/* ------------------------------- EPUB ----------------------------------- */

typedef struct {
    char id[64];
    char href[384];
    char media[64];
    char props[128];
} epub_item;

static void resolve_zip_href(const char *opf_path, const char *href, char *out, size_t out_size)
{
    char decoded[512];
    size_t used = 0;
    for (size_t i = 0; href[i] && used + 1 < sizeof(decoded); ++i) {
        if (href[i] == '#' ) {
            break;
        }
        if (href[i] == '%' && isxdigit((unsigned char)href[i + 1]) &&
            isxdigit((unsigned char)href[i + 2])) {
            char hex[3] = {href[i + 1], href[i + 2], 0};
            decoded[used++] = (char)strtol(hex, NULL, 16);
            i += 2;
        } else {
            decoded[used++] = href[i];
        }
    }
    decoded[used] = '\0';
    char combined[768];
    if (decoded[0] == '/') {
        snprintf(combined, sizeof(combined), "%s", decoded + 1);
    } else {
        const char *slash = strrchr(opf_path, '/');
        if (slash)
            snprintf(combined, sizeof(combined), "%.*s/%s", (int)(slash - opf_path), opf_path, decoded);
        else
            snprintf(combined, sizeof(combined), "%s", decoded);
    }
    /* Normalize . and .. components. */
    char *parts[64];
    int count = 0;
    char work[768];
    snprintf(work, sizeof(work), "%s", combined);
    char *cursor = work;
    while (*cursor) {
        while (*cursor == '/')
            ++cursor;
        if (!*cursor)
            break;
        char *start = cursor;
        while (*cursor && *cursor != '/')
            ++cursor;
        if (*cursor)
            *cursor++ = '\0';
        if (!strcmp(start, "."))
            continue;
        if (!strcmp(start, "..")) {
            if (count > 0)
                --count;
            continue;
        }
        if (count < 64)
            parts[count++] = start;
    }
    used = 0;
    for (int i = 0; i < count; ++i) {
        size_t len = strlen(parts[i]);
        if (used + len + 2 >= sizeof(combined) || used + len + 2 >= out_size)
            break;
        if (used)
            combined[used++] = '/';
        memcpy(combined + used, parts[i], len);
        used += len;
    }
    combined[used] = '\0';
    memcpy(out, combined, used + 1);
}

static bool properties_has(const char *props, const char *token)
{
    if (!props || !token)
        return false;
    size_t token_len = strlen(token);
    const char *p = props;
    while (*p) {
        while (*p == ' ' || *p == '\t')
            ++p;
        const char *start = p;
        while (*p && *p != ' ' && *p != '\t')
            ++p;
        if ((size_t)(p - start) == token_len && !strncasecmp(start, token, token_len))
            return true;
    }
    return false;
}

static bool zip_has_entry(book_zip *zip, const char *name)
{
    size_t count = book_zip_count(zip);
    for (size_t i = 0; i < count; ++i)
        if (book_zip_name_at(zip, i) && strcmp(book_zip_name_at(zip, i), name) == 0)
            return true;
    return false;
}

static void meta_from_epub(const char *path, book_meta_t *out)
{
    out->source_metadata = true;
    char error[96] = {0};
    book_zip *zip = book_zip_open(path, 2048, error, sizeof(error));
    if (!zip)
        return;
    size_t len = 0;
    char opf_path[512] = {0};
    unsigned char *container = book_zip_read(zip, "META-INF/container.xml", CONTAINER_MAX,
                                             &len, error, sizeof(error));
    if (container) {
        xml_reader reader;
        xml_reader_init(&reader, (const char *)container, len);
        xml_event event;
        while (xml_next(&reader, &event)) {
            if (event.kind == XML_EVENT_START && event_is(&event, "rootfile")) {
                const char *full = event_attr(&event, "full-path");
                if (full && *full) {
                    snprintf(opf_path, sizeof(opf_path), "%s", full);
                    break;
                }
            }
        }
        free(container);
    }
    if (!opf_path[0]) {
        size_t count = book_zip_count(zip);
        for (size_t i = 0; i < count; ++i) {
            const char *name = book_zip_name_at(zip, i);
            size_t nlen = strlen(name);
            if (nlen > 4 && !strcasecmp(name + nlen - 4, ".opf")) {
                snprintf(opf_path, sizeof(opf_path), "%s", name);
                break;
            }
        }
    }
    if (!opf_path[0]) {
        book_zip_close(zip);
        return;
    }
    unsigned char *opf = book_zip_read(zip, opf_path, OPF_MAX, &len, error, sizeof(error));
    if (!opf) {
        book_zip_close(zip);
        return;
    }
    epub_item *items = calloc(MANIFEST_MAX, sizeof(*items));
    int item_count = 0;
    char cover_id[64] = {0};
    char cover_href[384] = {0};
    char cover_media[64] = {0};
    char collection_id[64] = {0};
    char collection_name[BOOK_MAX_SERIES] = {0};
    bool metadata = false;
    xml_reader reader;
    xml_reader_init(&reader, (const char *)opf, len);
    xml_event event;
    xml_capture capture;
    memset(&capture, 0, sizeof(capture));
    while (xml_next(&reader, &event)) {
        if (capture_feed(&capture, &event)) {
            if (capture.mode == 1) {
                copy_text(out->title, sizeof(out->title), capture.buffer);
            } else if (capture.mode == 2) {
                add_author(out, capture.buffer);
            } else if (capture.mode == 3) {
                copy_text(out->language, sizeof(out->language), capture.buffer);
            } else if (capture.mode == 4) {
                copy_text(out->description, sizeof(out->description), capture.buffer);
            } else if (capture.mode == 5) {
                /* calibre meta content was handled on the start tag. */
            } else if (capture.mode == 6) {
                if (!strcasecmp(capture.property, "belongs-to-collection")) {
                    copy_text(collection_name, sizeof(collection_name), capture.buffer);
                } else if (!strcasecmp(capture.property, "group-position") && collection_id[0] &&
                           !strcasecmp(capture.refines + (capture.refines[0] == '#' ? 1 : 0),
                                       collection_id)) {
                    double value = 0;
                    if (parse_double_value(capture.buffer, &value)) {
                        out->has_series_index = true;
                        out->series_index = value;
                    }
                }
            }
            continue;
        }
        if (event.kind == XML_EVENT_START) {
            if (event_is(&event, "metadata")) {
                metadata = true;
                continue;
            }
            if (event_is(&event, "manifest")) {
                metadata = false;
                continue;
            }
            if (event_is(&event, "item") && !event.self_closing) {
                if (item_count < MANIFEST_MAX) {
                    epub_item *item = &items[item_count++];
                    const char *id = event_attr(&event, "id");
                    const char *href = event_attr(&event, "href");
                    const char *media = event_attr(&event, "media-type");
                    const char *props = event_attr(&event, "properties");
                    if (id)
                        snprintf(item->id, sizeof(item->id), "%s", id);
                    if (href)
                        snprintf(item->href, sizeof(item->href), "%s", href);
                    if (media)
                        snprintf(item->media, sizeof(item->media), "%s", media);
                    if (props)
                        snprintf(item->props, sizeof(item->props), "%s", props);
                    if (properties_has(props, "cover-image") && !cover_href[0]) {
                        if (href && *href) {
                            snprintf(cover_href, sizeof(cover_href), "%s", href);
                            if (media)
                                snprintf(cover_media, sizeof(cover_media), "%s", media);
                        }
                    }
                }
                continue;
            }
            if (event_is(&event, "item")) {
                if (item_count < MANIFEST_MAX) {
                    epub_item *item = &items[item_count++];
                    const char *id = event_attr(&event, "id");
                    const char *href = event_attr(&event, "href");
                    const char *media = event_attr(&event, "media-type");
                    const char *props = event_attr(&event, "properties");
                    if (id)
                        snprintf(item->id, sizeof(item->id), "%s", id);
                    if (href)
                        snprintf(item->href, sizeof(item->href), "%s", href);
                    if (media)
                        snprintf(item->media, sizeof(item->media), "%s", media);
                    if (props)
                        snprintf(item->props, sizeof(item->props), "%s", props);
                    if (properties_has(props, "cover-image") && !cover_href[0] && href && *href) {
                        snprintf(cover_href, sizeof(cover_href), "%s", href);
                        if (media)
                            snprintf(cover_media, sizeof(cover_media), "%s", media);
                    }
                }
                continue;
            }
            if (!metadata)
                continue;
            if (event_is(&event, "title") && !capture.active) {
                if (event.self_closing)
                    continue;
                capture_start(&capture, "title", 1, NULL, NULL);
            } else if (event_is(&event, "creator") && !capture.active) {
                if (event.self_closing)
                    continue;
                capture_start(&capture, "creator", 2, NULL, NULL);
            } else if (event_is(&event, "language") && !capture.active) {
                if (event.self_closing)
                    continue;
                capture_start(&capture, "language", 3, NULL, NULL);
            } else if (event_is(&event, "description") && !capture.active) {
                if (event.self_closing)
                    continue;
                capture_start(&capture, "description", 4, NULL, NULL);
            } else if (event_is(&event, "meta")) {
                const char *name = event_attr(&event, "name");
                const char *content = event_attr(&event, "content");
                const char *property = event_attr(&event, "property");
                if (name && content) {
                    if (!strcasecmp(name, "calibre:series")) {
                        copy_text(out->series, sizeof(out->series), content);
                    } else if (!strcasecmp(name, "calibre:series_index")) {
                        double value = 0;
                        if (parse_double_value(content, &value)) {
                            out->has_series_index = true;
                            out->series_index = value;
                        }
                    } else if (!strcasecmp(name, "cover")) {
                        snprintf(cover_id, sizeof(cover_id), "%s", content);
                    }
                }
                if (property && !event.self_closing) {
                    const char *id = event_attr(&event, "id");
                    const char *refines = event_attr(&event, "refines");
                    if (!strcasecmp(property, "belongs-to-collection") && id) {
                        snprintf(collection_id, sizeof(collection_id), "%s", id);
                        capture_start(&capture, "meta", 6, property, NULL);
                    } else if (!strcasecmp(property, "group-position") && refines) {
                        capture_start(&capture, "meta", 6, property, refines);
                    }
                }
            }
            continue;
        }
        if (event.kind == XML_EVENT_END) {
            if (event_is(&event, "metadata"))
                metadata = false;
        }
    }
    if (!out->series[0] && collection_name[0])
        copy_text(out->series, sizeof(out->series), collection_name);
    if (!cover_href[0] && cover_id[0]) {
        for (int i = 0; i < item_count; ++i) {
            if (!strcasecmp(items[i].id, cover_id) && items[i].href[0]) {
                snprintf(cover_href, sizeof(cover_href), "%s", items[i].href);
                snprintf(cover_media, sizeof(cover_media), "%s", items[i].media);
                break;
            }
        }
    }
    if (!cover_href[0]) {
        for (int i = 0; i < item_count; ++i) {
            if (strncasecmp(items[i].media, "image/", 6) == 0 &&
                (strcasestr(items[i].id, "cover") || strcasestr(items[i].href, "cover"))) {
                snprintf(cover_href, sizeof(cover_href), "%s", items[i].href);
                snprintf(cover_media, sizeof(cover_media), "%s", items[i].media);
                break;
            }
        }
    }
    if (cover_href[0]) {
        char resolved[512];
        resolve_zip_href(opf_path, cover_href, resolved, sizeof(resolved));
        if (resolved[0] && zip_has_entry(zip, resolved)) {
            out->has_cover = true;
            copy_text(out->cover_ref, sizeof(out->cover_ref), resolved);
            copy_text(out->cover_media, sizeof(out->cover_media), cover_media);
        }
    }
    free(items);
    free(opf);
    book_zip_close(zip);
}

/* -------------------------------- FB2 ----------------------------------- */

static unsigned short cp1251_to_unicode(unsigned char c)
{
    if (c < 0x80)
        return c;
    if (c >= 0xC0)
        return (unsigned short)(0x0410 + (c - 0xC0));
    static const unsigned short table[64] = {
        0x0402, 0x0403, 0x201A, 0x0453, 0x201E, 0x2026, 0x2020, 0x2021,
        0x20AC, 0x2030, 0x0409, 0x2039, 0x040A, 0x040C, 0x040B, 0x040F,
        0x0452, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
        0x0098, 0x2122, 0x0459, 0x203A, 0x045A, 0x045C, 0x045B, 0x045F,
        0x00A0, 0x040E, 0x045E, 0x0408, 0x00A4, 0x0490, 0x00A6, 0x00A7,
        0x0401, 0x00A9, 0x0404, 0x00AB, 0x00AC, 0x00AD, 0x00AE, 0x0407,
        0x00B0, 0x00B1, 0x0406, 0x0456, 0x0491, 0x00B5, 0x00B6, 0x00B7,
        0x0451, 0x2116, 0x0454, 0x00BB, 0x0458, 0x0405, 0x0455, 0x0457,
    };
    return table[c - 0x80];
}

static char *read_file_bounded(const char *path, size_t max_bytes, size_t *length_out)
{
    FILE *file = fopen(path, "rb");
    if (!file)
        return NULL;
    if (fseeko(file, 0, SEEK_END) != 0) {
        fclose(file);
        return NULL;
    }
    off_t size = ftello(file);
    if (size <= 0) {
        fclose(file);
        return NULL;
    }
    size_t want = (size_t)size > max_bytes ? max_bytes : (size_t)size;
    if (fseeko(file, 0, SEEK_SET) != 0) {
        fclose(file);
        return NULL;
    }
    char *buffer = malloc(want + 1);
    if (!buffer) {
        fclose(file);
        return NULL;
    }
    size_t got = fread(buffer, 1, want, file);
    fclose(file);
    buffer[got] = '\0';
    if (length_out)
        *length_out = got;
    return buffer;
}

static bool xml_declares_cp1251(const char *data, size_t len)
{
    size_t scan = len < 512 ? len : 512;
    char head[513];
    memcpy(head, data, scan);
    head[scan] = '\0';
    for (size_t i = 0; i < scan; ++i)
        head[i] = (char)tolower((unsigned char)head[i]);
    return strstr(head, "windows-1251") != NULL || strstr(head, "cp1251") != NULL;
}

static char *convert_cp1251(const char *input, size_t len, size_t *out_len)
{
    size_t cap = len * 3 + 1;
    char *out = malloc(cap);
    if (!out)
        return NULL;
    size_t used = 0;
    for (size_t i = 0; i < len; ++i) {
        unsigned char c = (unsigned char)input[i];
        if (c < 0x80) {
            out[used++] = (char)c;
        } else {
            unsigned short cp = cp1251_to_unicode(c);
            used = append_codepoint(out, used, cap, cp);
        }
    }
    out[used] = '\0';
    if (out_len)
        *out_len = used;
    return out;
}

static void meta_from_fb2_data(const char *data, size_t len, book_meta_t *out)
{
    xml_reader reader;
    xml_reader_init(&reader, data, len);
    xml_event event;
    xml_capture capture;
    memset(&capture, 0, sizeof(capture));
    bool in_title = false;
    bool in_author = false;
    bool in_coverpage = false;
    char field_first[BOOK_MAX_AUTHOR] = {0};
    char field_middle[BOOK_MAX_AUTHOR] = {0};
    char field_last[BOOK_MAX_AUTHOR] = {0};
    char field_nick[BOOK_MAX_AUTHOR] = {0};
    char cover_id[BOOK_MAX_COVER_REF] = {0};
    while (xml_next(&reader, &event)) {
        if (capture_feed(&capture, &event)) {
            if (capture.mode == 10) {
                copy_text(out->title, sizeof(out->title), capture.buffer);
            } else if (capture.mode == 11) {
                copy_text(out->language, sizeof(out->language), capture.buffer);
            } else if (capture.mode == 12) {
                copy_text(out->description, sizeof(out->description), capture.buffer);
            } else if (capture.mode == 13) {
                copy_text(field_first, sizeof(field_first), capture.buffer);
            } else if (capture.mode == 14) {
                copy_text(field_middle, sizeof(field_middle), capture.buffer);
            } else if (capture.mode == 15) {
                copy_text(field_last, sizeof(field_last), capture.buffer);
            } else if (capture.mode == 16) {
                copy_text(field_nick, sizeof(field_nick), capture.buffer);
            }
            continue;
        }
        if (event.kind == XML_EVENT_START) {
            if (event_is(&event, "title-info")) {
                in_title = !event.self_closing;
                continue;
            }
            if (event_is(&event, "author") && in_title) {
                in_author = !event.self_closing;
                field_first[0] = field_middle[0] = field_last[0] = field_nick[0] = '\0';
                continue;
            }
            if (event_is(&event, "coverpage") && in_title) {
                in_coverpage = !event.self_closing;
                continue;
            }
            if (event_is(&event, "sequence") && in_title) {
                const char *name = event_attr(&event, "name");
                const char *number = event_attr(&event, "number");
                if (name && *name)
                    copy_text(out->series, sizeof(out->series), name);
                double value = 0;
                if (number && parse_double_value(number, &value)) {
                    out->has_series_index = true;
                    out->series_index = value;
                }
                continue;
            }
            if (event_is(&event, "image") && in_title && in_coverpage) {
                const char *href = event_attr(&event, "href");
                if (href && href[0] == '#') {
                    snprintf(cover_id, sizeof(cover_id), "%s", href + 1);
                }
                continue;
            }
            if (event_is(&event, "binary")) {
                const char *id = event_attr(&event, "id");
                const char *type = event_attr(&event, "content-type");
                if (id && cover_id[0] && !strcmp(id, cover_id)) {
                    out->has_cover = true;
                    snprintf(out->cover_ref, sizeof(out->cover_ref), "%s", id);
                    if (type && *type)
                        snprintf(out->cover_media, sizeof(out->cover_media), "%s", type);
                }
                continue;
            }
            if (in_title && !capture.active) {
                if (event_is(&event, "book-title") && !event.self_closing)
                    capture_start(&capture, "book-title", 10, NULL, NULL);
                else if (event_is(&event, "lang") && !event.self_closing)
                    capture_start(&capture, "lang", 11, NULL, NULL);
                else if (event_is(&event, "annotation") && !event.self_closing)
                    capture_start(&capture, "annotation", 12, NULL, NULL);
                else if (in_author && event_is(&event, "first-name") && !event.self_closing)
                    capture_start(&capture, "first-name", 13, NULL, NULL);
                else if (in_author && event_is(&event, "middle-name") && !event.self_closing)
                    capture_start(&capture, "middle-name", 14, NULL, NULL);
                else if (in_author && event_is(&event, "last-name") && !event.self_closing)
                    capture_start(&capture, "last-name", 15, NULL, NULL);
                else if (in_author && event_is(&event, "nickname") && !event.self_closing)
                    capture_start(&capture, "nickname", 16, NULL, NULL);
            }
            continue;
        }
        if (event.kind == XML_EVENT_END) {
            if (event_is(&event, "title-info"))
                in_title = false;
            else if (event_is(&event, "coverpage"))
                in_coverpage = false;
            else if (event_is(&event, "author") && in_author) {
                in_author = false;
                if (field_first[0] || field_middle[0] || field_last[0]) {
                    char joined[BOOK_MAX_AUTHOR * 2];
                    size_t j = 0;
                    joined[0] = '\0';
                    const char *parts[3] = {field_first, field_middle, field_last};
                    for (int part = 0; part < 3; ++part) {
                        size_t plen = strlen(parts[part]);
                        if (!plen)
                            continue;
                        size_t need = plen + (j ? 1 : 0);
                        if (j + need + 1 >= sizeof(joined))
                            need = sizeof(joined) - 1 - j;
                        if (j)
                            joined[j++] = ' ';
                        size_t take = plen;
                        if (take > sizeof(joined) - 1 - j)
                            take = sizeof(joined) - 1 - j;
                        memcpy(joined + j, parts[part], take);
                        j += take;
                        joined[j] = '\0';
                    }
                    add_author(out, joined);
                } else if (field_nick[0]) {
                    add_author(out, field_nick);
                }
            }
        }
    }
    for (int i = 0; i < out->author_count; ++i)
        utf8_clean(out->authors[i]);
}

static void meta_from_fb2(const char *path, book_meta_t *out)
{
    out->source_metadata = true;
    size_t len = 0;
    char *data = read_file_bounded(path, FB2_META_MAX, &len);
    if (!data)
        return;
    char *converted = NULL;
    if (xml_declares_cp1251(data, len)) {
        size_t converted_len = 0;
        converted = convert_cp1251(data, len, &converted_len);
        if (converted) {
            free(data);
            data = converted;
            len = converted_len;
        }
    }
    if (len >= 3 && (unsigned char)data[0] == 0xEF && (unsigned char)data[1] == 0xBB &&
        (unsigned char)data[2] == 0xBF) {
        memmove(data, data + 3, len - 3);
        len -= 3;
        data[len] = '\0';
    }
    meta_from_fb2_data(data, len, out);
    free(data);
}

/* ---------------------------- cover extraction -------------------------- */

static bool magic_media(const unsigned char *bytes, size_t length, char *media, size_t media_size)
{
    if (length >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF) {
        snprintf(media, media_size, "image/jpeg");
        return true;
    }
    if (length >= 8 && bytes[0] == 0x89 && bytes[1] == 'P' && bytes[2] == 'N' &&
        bytes[3] == 'G' && bytes[4] == 0x0D && bytes[5] == 0x0A && bytes[6] == 0x1A &&
        bytes[7] == 0x0A) {
        snprintf(media, media_size, "image/png");
        return true;
    }
    if (length >= 6 && bytes[0] == 'G' && bytes[1] == 'I' && bytes[2] == 'F') {
        snprintf(media, media_size, "image/gif");
        return true;
    }
    if (length >= 12 && bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' &&
        bytes[3] == 'F' && bytes[8] == 'W' && bytes[9] == 'E' && bytes[10] == 'B' &&
        bytes[11] == 'P') {
        snprintf(media, media_size, "image/webp");
        return true;
    }
    return false;
}

static unsigned char *extract_fb2_cover(const char *path, const char *binary_id,
                                        size_t *length_out, char *media, size_t media_size)
{
    size_t xml_len = 0;
    char *data = read_file_bounded(path, FB2_COVER_MAX, &xml_len);
    if (!data)
        return NULL;
    char *converted = NULL;
    if (xml_declares_cp1251(data, xml_len)) {
        size_t converted_len = 0;
        converted = convert_cp1251(data, xml_len, &converted_len);
        if (converted) {
            free(data);
            data = converted;
            xml_len = converted_len;
        }
    }
    xml_reader reader;
    xml_reader_init(&reader, data, xml_len);
    xml_event event;
    bool in_binary = false;
    bool matched = false;
    unsigned char *out = NULL;
    size_t out_cap = 0;
    size_t out_used = 0;
    int b64_value = 0;
    int b64_bits = 0;
    int b64_count = 0;
    while (xml_next(&reader, &event)) {
        if (event.kind == XML_EVENT_START && event_is(&event, "binary")) {
            const char *id = event_attr(&event, "id");
            const char *type = event_attr(&event, "content-type");
            in_binary = id && !strcmp(id, binary_id);
            matched = in_binary;
            if (in_binary) {
                if (type && *type)
                    snprintf(media, media_size, "%s", type);
                out_cap = 64 * 1024;
                out = malloc(out_cap);
                if (!out)
                    break;
                out_used = 0;
                b64_value = 0;
                b64_bits = 0;
                b64_count = 0;
            }
            continue;
        }
        if (event.kind == XML_EVENT_TEXT && in_binary && out) {
            for (size_t i = 0; i < event.text_len; ++i) {
                unsigned char c = (unsigned char)event.text[i];
                int value;
                if (c >= 'A' && c <= 'Z')
                    value = c - 'A';
                else if (c >= 'a' && c <= 'z')
                    value = c - 'a' + 26;
                else if (c >= '0' && c <= '9')
                    value = c - '0' + 52;
                else if (c == '+')
                    value = 62;
                else if (c == '/')
                    value = 63;
                else
                    continue;
                b64_value = (b64_value << 6) | value;
                b64_bits += 6;
                b64_count++;
                if (b64_bits >= 8) {
                    b64_bits -= 8;
                    unsigned char byte = (unsigned char)((b64_value >> b64_bits) & 0xFF);
                    b64_value &= (1 << b64_bits) - 1;
                    if (out_used >= COVER_MAX)
                        goto done;
                    if (out_used >= out_cap) {
                        size_t next_cap = out_cap * 2;
                        if (next_cap > COVER_MAX)
                            next_cap = COVER_MAX;
                        unsigned char *grown = realloc(out, next_cap);
                        if (!grown)
                            goto done;
                        out = grown;
                        out_cap = next_cap;
                    }
                    out[out_used++] = byte;
                }
            }
            continue;
        }
        if (event.kind == XML_EVENT_END && event_is(&event, "binary") && in_binary) {
            in_binary = false;
            break;
        }
    }
done:
    free(data);
    if (!out)
        return NULL;
    if (!matched || out_used == 0) {
        free(out);
        return NULL;
    }
    if (b64_count % 4 == 1 || (b64_count % 4 != 0)) {
        /* Tolerate missing padding but reject absurd truncation. */
        if (out_used < 4) {
            free(out);
            return NULL;
        }
    }
    char detected[32];
    if (magic_media(out, out_used, detected, sizeof(detected)))
        snprintf(media, media_size, "%s", detected);
    else if (!media[0] || strncasecmp(media, "image/", 6) != 0)
        snprintf(media, media_size, "image/jpeg");
    *length_out = out_used;
    return out;
}

unsigned char *book_meta_cover(const char *full_path, const char *format, const book_meta_t *meta,
                               size_t *length_out, char *media_type, size_t media_type_size)
{
    if (length_out)
        *length_out = 0;
    if (media_type && media_type_size)
        media_type[0] = '\0';
    if (!full_path || !format || !meta || !meta->has_cover)
        return NULL;
    if (!strcasecmp(format, "fb2"))
        return extract_fb2_cover(full_path, meta->cover_ref, length_out, media_type, media_type_size);
    if (!strcasecmp(format, "epub")) {
        char error[96] = {0};
        book_zip *zip = book_zip_open(full_path, 2048, error, sizeof(error));
        if (!zip)
            return NULL;
        size_t length = 0;
        unsigned char *bytes = book_zip_read(zip, meta->cover_ref, COVER_MAX, &length,
                                             error, sizeof(error));
        book_zip_close(zip);
        if (!bytes)
            return NULL;
        char detected[32] = {0};
        if (!magic_media(bytes, length, detected, sizeof(detected))) {
            free(bytes);
            return NULL;
        }
        if (media_type && media_type_size)
            snprintf(media_type, media_type_size, "%s", detected);
        if (length_out)
            *length_out = length;
        return bytes;
    }
    return NULL;
}

void book_meta_read(const char *full_path, const char *format, book_meta_t *out)
{
    memset(out, 0, sizeof(*out));
    if (!full_path || !format)
        return;
    if (!strcasecmp(format, "epub"))
        meta_from_epub(full_path, out);
    else if (!strcasecmp(format, "fb2"))
        meta_from_fb2(full_path, out);
    if (out->source_metadata && !out->title[0] && !out->author_count && !out->series[0] &&
        !out->language[0] && !out->description[0] && !out->has_cover)
        out->source_metadata = false;
    trim_in_place(out->title);
    trim_in_place(out->series);
    trim_in_place(out->language);
    trim_in_place(out->description);
    utf8_clean(out->title);
    utf8_clean(out->series);
    utf8_clean(out->language);
    utf8_clean(out->description);
}
