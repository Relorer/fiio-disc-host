#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "soundcloud_mock_transport.h"
#include "json_util.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    char *key;
    char *value;
} mock_query_param;

typedef struct {
    char *name;
    char *url;
    mock_query_param *query;
    int query_count;
    int status;
    long retry_after;
    char *file;
    char *content_type;
} mock_route;

struct sc_mock_transport {
    char *dir;
    mock_route *routes;
    int route_count;
    int requests;
    char last_error[512];
};

static void *xmalloc(size_t size)
{
    void *ptr = malloc(size ? size : 1);
    if (!ptr) {
        fprintf(stderr, "soundcloud mock transport: out of memory\n");
        exit(2);
    }
    return ptr;
}

static char *xstrndup(const char *text, size_t len)
{
    char *copy = xmalloc(len + 1);
    memcpy(copy, text, len);
    copy[len] = '\0';
    return copy;
}

static char *xstrdup(const char *text)
{
    return xstrndup(text ? text : "", text ? strlen(text) : 0);
}

static char *read_file(const char *path, size_t *out_len)
{
    FILE *file = fopen(path, "rb");
    if (!file)
        return NULL;
    if (fseek(file, 0, SEEK_END) != 0) {
        fclose(file);
        return NULL;
    }
    long size = ftell(file);
    if (size < 0 || fseek(file, 0, SEEK_SET) != 0) {
        fclose(file);
        return NULL;
    }
    char *data = xmalloc((size_t)size + 1);
    size_t got = size ? fread(data, 1, (size_t)size, file) : 0;
    fclose(file);
    if (got != (size_t)size) {
        free(data);
        return NULL;
    }
    data[got] = '\0';
    if (out_len)
        *out_len = got;
    return data;
}

static bool parse_json_text(json_val *doc, const char *text)
{
    const char *end = json_value(doc, text);
    if (!end)
        return false;
    while (*end == ' ' || *end == '\t' || *end == '\r' || *end == '\n')
        ++end;
    if (*end) {
        json_free(doc);
        return false;
    }
    return true;
}

static const char *string_field(const json_val *object, const char *key)
{
    const json_val *value = json_get(object, key);
    return value && value->type == JV_STR ? value->str : NULL;
}

static int hex_digit(char c)
{
    if (c >= '0' && c <= '9')
        return c - '0';
    if (c >= 'a' && c <= 'f')
        return c - 'a' + 10;
    if (c >= 'A' && c <= 'F')
        return c - 'A' + 10;
    return -1;
}

static char *percent_decode(const char *text, size_t len)
{
    char *out = xmalloc(len + 1);
    size_t used = 0;
    for (size_t i = 0; i < len; ++i) {
        char c = text[i];
        if (c == '%' && i + 2 < len && hex_digit(text[i + 1]) >= 0 && hex_digit(text[i + 2]) >= 0) {
            out[used++] = (char)((hex_digit(text[i + 1]) << 4) | hex_digit(text[i + 2]));
            i += 2;
        } else if (c == '+') {
            out[used++] = ' ';
        } else {
            out[used++] = c;
        }
    }
    out[used] = '\0';
    return out;
}

static void parse_query(const char *query, mock_query_param **out_params, int *out_count)
{
    *out_params = NULL;
    *out_count = 0;
    if (!query || !*query)
        return;
    int capacity = 0;
    const char *cursor = query;
    while (*cursor) {
        const char *amp = strchr(cursor, '&');
        size_t part_len = amp ? (size_t)(amp - cursor) : strlen(cursor);
        const char *eq = memchr(cursor, '=', part_len);
        const char *key_start = cursor;
        size_t key_len = eq ? (size_t)(eq - cursor) : part_len;
        const char *val_start = eq ? eq + 1 : cursor + part_len;
        size_t val_len = eq ? part_len - key_len - 1 : 0;
        if (*out_count == capacity) {
            capacity = capacity ? capacity * 2 : 8;
            mock_query_param *grown = realloc(*out_params, (size_t)capacity * sizeof(**out_params));
            if (!grown) {
                fprintf(stderr, "soundcloud mock transport: out of memory\n");
                exit(2);
            }
            *out_params = grown;
        }
        (*out_params)[*out_count].key = percent_decode(key_start, key_len);
        (*out_params)[*out_count].value = percent_decode(val_start, val_len);
        (*out_count)++;
        if (!amp)
            break;
        cursor = amp + 1;
    }
}

static const char *query_lookup(mock_query_param *params, int count, const char *key)
{
    for (int i = 0; i < count; ++i)
        if (!strcmp(params[i].key, key))
            return params[i].value;
    return NULL;
}

static void free_query(mock_query_param *params, int count)
{
    for (int i = 0; i < count; ++i) {
        free(params[i].key);
        free(params[i].value);
    }
    free(params);
}

static void set_error(sc_mock_transport *mock, const char *message, const char *detail)
{
    snprintf(mock->last_error, sizeof(mock->last_error), "%s%s", message, detail ? detail : "");
}

static bool load_route(sc_mock_transport *mock, const json_val *object, mock_route *route)
{
    const char *name = string_field(object, "name");
    const char *url = string_field(object, "url");
    const char *file = string_field(object, "file");
    const json_val *status = json_get(object, "status");
    if (!name || !url || !file || !status || status->type != JV_NUM || status->num < 100 || status->num > 599) {
        set_error(mock, "malformed route in routes.json", NULL);
        return false;
    }
    memset(route, 0, sizeof(*route));
    route->name = xstrdup(name);
    route->url = xstrdup(url);
    route->file = xstrdup(file);
    route->status = (int)status->num;
    const char *content_type = string_field(object, "contentType");
    route->content_type = xstrdup(content_type ? content_type : "");
    const json_val *retry_after = json_get(object, "retryAfter");
    if (retry_after) {
        if (retry_after->type != JV_NUM || retry_after->num < 0) {
            set_error(mock, "invalid retryAfter in route ", name);
            return false;
        }
        route->retry_after = (long)retry_after->num;
    }
    const json_val *query = json_get(object, "query");
    if (query) {
        if (query->type != JV_OBJ) {
            set_error(mock, "invalid query in route ", name);
            return false;
        }
        route->query_count = query->count;
        if (route->query_count) {
            route->query = xmalloc((size_t)route->query_count * sizeof(*route->query));
            for (int i = 0; i < route->query_count; ++i) {
                const json_val *value = &query->children[i];
                if (value->type != JV_STR) {
                    set_error(mock, "non-string query value in route ", name);
                    return false;
                }
                route->query[i].key = xstrdup(query->keys[i]);
                route->query[i].value = xstrdup(value->str);
            }
        }
    }
    return true;
}

static void free_route(mock_route *route)
{
    free(route->name);
    free(route->url);
    free(route->file);
    free(route->content_type);
    free_query(route->query, route->query_count);
}

sc_mock_transport *sc_mock_transport_load(const char *fixtures_dir)
{
    char path[1024];
    snprintf(path, sizeof(path), "%s/routes.json", fixtures_dir);
    char *text = read_file(path, NULL);
    if (!text) {
        fprintf(stderr, "soundcloud mock transport: cannot read %s\n", path);
        return NULL;
    }
    json_val doc;
    if (!parse_json_text(&doc, text)) {
        fprintf(stderr, "soundcloud mock transport: invalid JSON in %s\n", path);
        free(text);
        return NULL;
    }
    const json_val *routes = json_get(&doc, "routes");
    if (!routes || routes->type != JV_ARR) {
        fprintf(stderr, "soundcloud mock transport: %s has no routes array\n", path);
        json_free(&doc);
        free(text);
        return NULL;
    }
    sc_mock_transport *mock = calloc(1, sizeof(*mock));
    if (!mock) {
        fprintf(stderr, "soundcloud mock transport: out of memory\n");
        exit(2);
    }
    mock->dir = xstrdup(fixtures_dir);
    mock->route_count = routes->count;
    mock->routes = xmalloc((size_t)mock->route_count * sizeof(*mock->routes));
    for (int i = 0; i < mock->route_count; ++i) {
        memset(&mock->routes[i], 0, sizeof(mock->routes[i]));
        if (routes->children[i].type != JV_OBJ || !load_route(mock, &routes->children[i], &mock->routes[i])) {
            fprintf(stderr, "soundcloud mock transport: %s\n", mock->last_error);
            free_route(&mock->routes[i]);
            mock->route_count = i;
            sc_mock_transport_free(mock);
            json_free(&doc);
            free(text);
            return NULL;
        }
    }
    json_free(&doc);
    free(text);
    return mock;
}

void sc_mock_transport_free(sc_mock_transport *mock)
{
    if (!mock)
        return;
    for (int i = 0; i < mock->route_count; ++i)
        free_route(&mock->routes[i]);
    free(mock->routes);
    free(mock->dir);
    free(mock);
}

int sc_mock_transport_get(sc_mock_transport *mock, const char *url, sc_mock_response *out)
{
    memset(out, 0, sizeof(*out));
    out->status = SC_MOCK_UNMATCHED;
    if (!mock) {
        out->status = SC_MOCK_UNMATCHED;
        return SC_MOCK_UNMATCHED;
    }
    const char *question = strchr(url, '?');
    size_t base_len = question ? (size_t)(question - url) : strlen(url);
    mock_query_param *actual = NULL;
    int actual_count = 0;
    parse_query(question ? question + 1 : "", &actual, &actual_count);

    mock_route *matched = NULL;
    for (int i = 0; i < mock->route_count; ++i) {
        mock_route *route = &mock->routes[i];
        if (strlen(route->url) != base_len || strncmp(route->url, url, base_len) != 0)
            continue;
        bool query_ok = true;
        for (int q = 0; q < route->query_count; ++q) {
            const char *got = query_lookup(actual, actual_count, route->query[q].key);
            if (!got || strcmp(got, route->query[q].value) != 0) {
                query_ok = false;
                break;
            }
        }
        if (!query_ok)
            continue;
        matched = route;
        break;
    }
    free_query(actual, actual_count);

    if (!matched) {
        set_error(mock, "unmatched URL: ", url);
        return SC_MOCK_UNMATCHED;
    }

    char file_path[1024];
    snprintf(file_path, sizeof(file_path), "%s/%s", mock->dir, matched->file);
    size_t body_len = 0;
    char *body = read_file(file_path, &body_len);
    if (!body) {
        set_error(mock, "missing fixture file: ", file_path);
        return SC_MOCK_UNMATCHED;
    }
    mock->requests++;
    out->status = matched->status;
    out->body = body;
    out->body_len = body_len;
    snprintf(out->content_type, sizeof(out->content_type), "%s", matched->content_type);
    out->retry_after = matched->retry_after;
    out->route = matched->name;
    return matched->status;
}

void sc_mock_response_free(sc_mock_response *out)
{
    if (!out)
        return;
    free(out->body);
    memset(out, 0, sizeof(*out));
}

int sc_mock_transport_requests(const sc_mock_transport *mock)
{
    return mock ? mock->requests : 0;
}

const char *sc_mock_transport_last_error(const sc_mock_transport *mock)
{
    return mock ? mock->last_error : "no mock transport";
}
