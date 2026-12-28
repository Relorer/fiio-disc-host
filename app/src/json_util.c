#include "json_util.h"
#include <ctype.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
static const char *json_skip(const char *p)
{
    while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')
        ++p;
    return p;
}

/* Append one UTF-8 encoded codepoint (caller guarantees < 0x110000). */
static bool json_push_cp(char **buf, size_t *used, size_t *capacity, unsigned cp)
{
    char enc[4];
    int n = 0;
    if (cp < 0x80) {
        enc[n++] = (char)cp;
    } else if (cp < 0x800) {
        enc[n++] = (char)(0xC0 | cp >> 6);
        enc[n++] = (char)(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
        enc[n++] = (char)(0xE0 | cp >> 12);
        enc[n++] = (char)(0x80 | ((cp >> 6) & 0x3F));
        enc[n++] = (char)(0x80 | (cp & 0x3F));
    } else {
        enc[n++] = (char)(0xF0 | cp >> 18);
        enc[n++] = (char)(0x80 | ((cp >> 12) & 0x3F));
        enc[n++] = (char)(0x80 | ((cp >> 6) & 0x3F));
        enc[n++] = (char)(0x80 | (cp & 0x3F));
    }
    for (int i = 0; i < n; ++i) {
        if (*used + 1 >= *capacity) {
            size_t grown_size = *capacity * 2;
            char *grown = realloc(*buf, grown_size);
            if (!grown)
                return false;
            *buf = grown;
            *capacity = grown_size;
        }
        (*buf)[(*used)++] = enc[i];
    }
    return true;
}

static const char *json_hex4(const char *p, unsigned *out)
{
    unsigned cp = 0;
    for (int i = 0; i < 4; ++i) {
        char h = *p++;
        unsigned digit;
        if (h >= '0' && h <= '9')
            digit = (unsigned)(h - '0');
        else if (h >= 'a' && h <= 'f')
            digit = (unsigned)(h - 'a' + 10);
        else if (h >= 'A' && h <= 'F')
            digit = (unsigned)(h - 'A' + 16);
        else
            return NULL;
        cp = cp * 16 + digit;
    }
    *out = cp;
    return p;
}

static const char *json_string(json_val *out, const char *p)
{
    if (*p != '"')
        return NULL;
    ++p;
    size_t capacity = 64, used = 0;
    char *value = malloc(capacity);
    if (!value)
        return NULL;
    for (;;) {
        char ch = *p;
        if (ch == '\0') {
            free(value);
            return NULL;
        }
        if (ch == '"') {
            ++p;
            break;
        }
        if (ch == '\\') {
            ++p;
            char esc = *p++;
            if (!esc) {
                free(value);
                return NULL;
            }
            switch (esc) {
            case 'n':
                ch = '\n';
                break;
            case 't':
                ch = '\t';
                break;
            case 'r':
                ch = '\r';
                break;
            case 'b':
                ch = '\b';
                break;
            case 'f':
                ch = '\f';
                break;
            case 'u': {
                unsigned cp = 0;
                p = json_hex4(p, &cp);
                if (!p) {
                    free(value);
                    return NULL;
                }
                /* Combine surrogate pairs into the astral codepoint. */
                if (cp >= 0xD800 && cp <= 0xDBFF && p[0] == '\\' && p[1] == 'u') {
                    unsigned low = 0;
                    const char *after = json_hex4(p + 2, &low);
                    if (after && low >= 0xDC00 && low <= 0xDFFF) {
                        cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
                        p = after;
                    }
                }
                if (!json_push_cp(&value, &used, &capacity, cp)) {
                    free(value);
                    return NULL;
                }
                continue;
            }
            default:
                ch = esc;
            }
        } else {
            ++p;
        }
        /* Literal JSON text is already UTF-8. Only Unicode escapes need encoding. */
        if (used + 1 >= capacity) {
            char *grown = realloc(value, capacity * 2);
            if (!grown) {
                free(value);
                return NULL;
            }
            value = grown;
            capacity *= 2;
        }
        value[used++] = ch;
    }
    value[used] = '\0';
    out->type = JV_STR;
    out->str = value;
    return p;
}

void json_free(json_val *value)
{
    for (int i = 0; i < value->count; ++i) {
        if (value->keys)
            free(value->keys[i]);
        json_free(&value->children[i]);
    }
    free(value->children);
    free(value->keys);
    if (value->type == JV_STR)
        free(value->str);
    value->children = NULL;
    value->keys = NULL;
}

static const char *json_array(json_val *out, const char *p)
{
    out->type = JV_ARR;
    ++p;
    int capacity = 8;
    out->children = malloc((size_t)capacity * sizeof(*out->children));
    if (!out->children)
        return NULL;
    p = json_skip(p);
    if (*p == ']')
        return p + 1;
    for (;;) {
        if (out->count == capacity) {
            capacity *= 2;
            json_val *grown = realloc(out->children, (size_t)capacity * sizeof(*grown));
            if (!grown)
                return NULL;
            out->children = grown;
        }
        p = json_value(&out->children[out->count], p);
        if (!p) {
            json_free(&out->children[out->count]);
            return NULL;
        }
        ++out->count;
        p = json_skip(p);
        if (*p == ',') {
            ++p;
            continue;
        }
        if (*p == ']')
            return p + 1;
        return NULL;
    }
}

static const char *json_object(json_val *out, const char *p)
{
    out->type = JV_OBJ;
    ++p;
    int capacity = 8;
    out->children = malloc((size_t)capacity * sizeof(*out->children));
    out->keys = malloc((size_t)capacity * sizeof(*out->keys));
    if (!out->children || !out->keys)
        return NULL;
    p = json_skip(p);
    if (*p == '}')
        return p + 1;
    for (;;) {
        json_val key;
        memset(&key, 0, sizeof(key));
        p = json_skip(p);
        p = json_string(&key, p);
        if (!p)
            return NULL;
        p = json_skip(p);
        if (*p != ':') {
            free(key.str);
            return NULL;
        }
        ++p;
        if (out->count == capacity) {
            capacity *= 2;
            json_val *grown = realloc(out->children, (size_t)capacity * sizeof(*grown));
            if (grown)
                out->children = grown;
            char **keys = realloc(out->keys, (size_t)capacity * sizeof(*keys));
            if (keys)
                out->keys = keys;
            if (!grown || !keys) {
                free(key.str);
                return NULL;
            }
        }
        p = json_value(&out->children[out->count], p);
        if (!p) {
            json_free(&out->children[out->count]);
            free(key.str);
            return NULL;
        }
        out->keys[out->count] = key.str;
        key.str = NULL;
        ++out->count;
        p = json_skip(p);
        if (*p == ',') {
            ++p;
            continue;
        }
        if (*p == '}')
            return p + 1;
        return NULL;
    }
}

static const char *parse_value(json_val *, const char *);
const char *json_value(json_val *out, const char *p)
{
    static _Thread_local int depth;
    if (depth >= 64) {
        memset(out, 0, sizeof(*out));
        return NULL;
    }
    depth++;
    const char *end = parse_value(out, p);
    depth--;
    out->start = json_skip(p);
    out->end = end;
    return end;
}
static const char *parse_value(json_val *out, const char *p)
{
    memset(out, 0, sizeof(*out));
    p = json_skip(p);
    if (*p == '"')
        return json_string(out, p);
    if (*p == '{')
        return json_object(out, p);
    if (*p == '[')
        return json_array(out, p);
    if (!strncmp(p, "true", 4)) {
        out->type = JV_BOOL;
        out->boolean = true;
        return p + 4;
    }
    if (!strncmp(p, "false", 5)) {
        out->type = JV_BOOL;
        return p + 5;
    }
    if (!strncmp(p, "null", 4)) {
        out->type = JV_NULL;
        return p + 4;
    }
    const char *number = p;
    if (*p == '-')
        ++p;
    if (!isdigit((unsigned char)*p))
        return NULL;
    if (*p++ != '0')
        while (isdigit((unsigned char)*p))
            ++p;
    if (*p == '.') {
        ++p;
        if (!isdigit((unsigned char)*p))
            return NULL;
        while (isdigit((unsigned char)*p))
            ++p;
    }
    if (*p == 'e' || *p == 'E') {
        ++p;
        if (*p == '+' || *p == '-')
            ++p;
        if (!isdigit((unsigned char)*p))
            return NULL;
        while (isdigit((unsigned char)*p))
            ++p;
    }
    double num = strtod(number, NULL);
    if (!isfinite(num))
        return NULL;
    out->type = JV_NUM;
    out->num = num;
    return p;
}

const json_val *json_get(const json_val *object, const char *key)
{
    if (!object || object->type != JV_OBJ)
        return NULL;
    for (int i = 0; i < object->count; ++i)
        if (!strcmp(object->keys[i], key))
            return &object->children[i];
    return NULL;
}

static void quote(FILE *f, const char *s)
{
    fputc('"', f);
    for (; *s; s++) {
        unsigned char c = *s;
        if (c < 32)
            fprintf(f, "\\u%04x", c);
        else {
            if (c == '"' || c == '\\')
                fputc('\\', f);
            fputc(c, f);
        }
    }
    fputc('"', f);
}
void json_write(FILE *f, const json_val *v)
{
    switch (v->type) {
    case JV_NULL:
        fputs("null", f);
        break;
    case JV_STR:
        quote(f, v->str);
        break;
    case JV_NUM:
        fprintf(f, "%.17g", v->num);
        break;
    case JV_BOOL:
        fputs(v->boolean ? "true" : "false", f);
        break;
    default: {
        bool obj = v->type == JV_OBJ;
        fputc(obj ? '{' : '[', f);
        for (int i = 0; i < v->count; i++) {
            if (i)
                fputc(',', f);
            if (obj) {
                quote(f, v->keys[i]);
                fputc(':', f);
            }
            json_write(f, v->children + i);
        }
        fputc(obj ? '}' : ']', f);
    }
    }
}
