#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "soundcloud_api.h"

#include <ctype.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SC_CLIENT_ID_CONNECT_TIMEOUT_MS SC_HTTP_DEFAULT_CONNECT_TIMEOUT_MS
#define SC_CLIENT_ID_TRANSFER_TIMEOUT_MS 30000L

/* ------------------------------------------------------------------ */
/* client_id cache                                                      */
/* ------------------------------------------------------------------ */

static pthread_mutex_t g_cache_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cache_cond = PTHREAD_COND_INITIALIZER;
static bool g_cache_has_id;
static char g_cache_id[SC_CLIENT_ID_LEN + 1];
static uint64_t g_cache_version;
static bool g_cache_fetching;
static uint64_t g_cache_fetch_seq;
static sc_api_result g_cache_last_fetch_result = SC_API_OK;

void sc_client_id_cache_reset(void)
{
    pthread_mutex_lock(&g_cache_mutex);
    g_cache_has_id = false;
    memset(g_cache_id, 0, sizeof(g_cache_id));
    g_cache_version++;
    g_cache_fetching = false;
    g_cache_fetch_seq++;
    g_cache_last_fetch_result = SC_API_OK;
    pthread_cond_broadcast(&g_cache_cond);
    pthread_mutex_unlock(&g_cache_mutex);
}

static void cache_invalidate_version(uint64_t version)
{
    pthread_mutex_lock(&g_cache_mutex);
    if (g_cache_has_id && g_cache_version == version) {
        g_cache_has_id = false;
        memset(g_cache_id, 0, sizeof(g_cache_id));
        g_cache_version++;
    }
    pthread_mutex_unlock(&g_cache_mutex);
}

/* ------------------------------------------------------------------ */
/* HTML/JS extraction (no JavaScript execution)                         */
/* ------------------------------------------------------------------ */

static bool is_ascii_alnum(unsigned char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

static char ascii_lower(char c)
{
    if (c >= 'A' && c <= 'Z')
        return (char)(c - 'A' + 'a');
    return c;
}

/* Matches the separator and 32-character [A-Za-z0-9] value at offset j.
 * Accepts client_id:"...", client_id:'...', client_id=... and whitespace
 * around ':'/'='. Does not execute or unescape JavaScript. */
static bool match_client_id_at(const char *data, size_t len, size_t j,
                               char out[SC_CLIENT_ID_LEN + 1])
{
    while (j < len && isspace((unsigned char)data[j]))
        j++;
    if (j >= len || (data[j] != ':' && data[j] != '='))
        return false;
    j++;
    while (j < len && isspace((unsigned char)data[j]))
        j++;
    if (j >= len)
        return false;
    char quote = 0;
    if (data[j] == '"' || data[j] == '\'') {
        quote = data[j];
        j++;
    }
    if (j + SC_CLIENT_ID_LEN > len)
        return false;
    for (size_t k = 0; k < SC_CLIENT_ID_LEN; ++k) {
        if (!is_ascii_alnum((unsigned char)data[j + k]))
            return false;
    }
    size_t end = j + SC_CLIENT_ID_LEN;
    if (end < len) {
        unsigned char next = (unsigned char)data[end];
        if (is_ascii_alnum(next) || next == '_')
            return false;
        if (quote && next != (unsigned char)quote)
            return false;
    } else if (quote) {
        return false;
    }
    memcpy(out, data + j, SC_CLIENT_ID_LEN);
    out[SC_CLIENT_ID_LEN] = '\0';
    return true;
}

/* Finds a 32-character client_id literal in a JS asset. */
static bool find_client_id(const char *data, size_t len, char out[SC_CLIENT_ID_LEN + 1])
{
    static const char key[] = "client_id";
    const size_t key_len = sizeof(key) - 1;
    if (!data || !out || len < key_len + SC_CLIENT_ID_LEN)
        return false;
    for (size_t i = 0; i + key_len <= len; ++i) {
        if (memcmp(data + i, key, key_len) != 0)
            continue;
        if (i > 0) {
            unsigned char prev = (unsigned char)data[i - 1];
            if (is_ascii_alnum(prev) || prev == '_')
                continue;
        }
        size_t j = i + key_len;
        if (match_client_id_at(data, len, j, out))
            return true;
        /* Quoted object key: "client_id":"..." */
        if (j < len && (data[j] == '"' || data[j] == '\'') &&
            match_client_id_at(data, len, j + 1, out))
            return true;
    }
    return false;
}

typedef struct {
    char urls[SC_CLIENT_ID_MAX_SCRIPTS][SC_HTTP_MAX_URL];
    size_t count;
} sc_script_list;

static bool prefix_ci(const char *text, size_t len, const char *needle)
{
    size_t needle_len = strlen(needle);
    if (len < needle_len)
        return false;
    for (size_t i = 0; i < needle_len; ++i)
        if (ascii_lower(text[i]) != ascii_lower(needle[i]))
            return false;
    return true;
}

static bool normalize_asset_url(const char *raw, size_t raw_len,
                                char out[SC_HTTP_MAX_URL])
{
    while (raw_len > 0 && (raw[0] == ' ' || raw[0] == '\t' || raw[0] == '\r' ||
                           raw[0] == '\n'))
        raw++, raw_len--;
    while (raw_len > 0 && (raw[raw_len - 1] == ' ' || raw[raw_len - 1] == '\t' ||
                           raw[raw_len - 1] == '\r' || raw[raw_len - 1] == '\n'))
        raw_len--;
    static const char https_prefix[] = "https://a-v2.sndcdn.com/assets/";
    static const char proto_prefix[] = "//a-v2.sndcdn.com/assets/";
    size_t prefix_len = 0;
    if (raw_len >= sizeof(https_prefix) - 1 &&
        !strncmp(raw, https_prefix, sizeof(https_prefix) - 1)) {
        prefix_len = 0;
    } else if (raw_len >= sizeof(proto_prefix) - 1 &&
               !strncmp(raw, proto_prefix, sizeof(proto_prefix) - 1)) {
        prefix_len = 6;
    } else {
        return false;
    }
    if (raw_len < 32 || raw_len + prefix_len >= SC_HTTP_MAX_URL)
        return false;
    /* Only fetch JavaScript-looking assets on the allowlisted asset host. */
    bool has_js = false;
    for (size_t i = 0; i + 3 <= raw_len; ++i) {
        if (!strncmp(raw + i, ".js", 3)) {
            has_js = true;
            break;
        }
    }
    if (!has_js)
        return false;
    size_t used = 0;
    if (prefix_len && used + prefix_len < SC_HTTP_MAX_URL) {
        memcpy(out, "https:", 6);
        used = 6;
    }
    if (used + raw_len >= SC_HTTP_MAX_URL)
        return false;
    memcpy(out + used, raw, raw_len);
    out[used + raw_len] = '\0';
    return true;
}

static void add_script_url(sc_script_list *list, const char *url)
{
    if (list->count >= SC_CLIENT_ID_MAX_SCRIPTS)
        return;
    for (size_t i = 0; i < list->count; ++i)
        if (!strcmp(list->urls[i], url))
            return;
    snprintf(list->urls[list->count], SC_HTTP_MAX_URL, "%s", url);
    list->count++;
}

/* Extracts src="..." from a <script ...> tag range. */
static bool find_src_attribute(const char *html, size_t begin, size_t end,
                               const char **value, size_t *value_len)
{
    size_t i = begin;
    while (i < end) {
        while (i < end && isspace((unsigned char)html[i]))
            i++;
        if (i >= end)
            break;
        if (html[i] == '/') {
            i++;
            continue;
        }
        size_t name_start = i;
        while (i < end && html[i] != '=' && !isspace((unsigned char)html[i]) &&
               html[i] != '>' && html[i] != '/')
            i++;
        size_t name_len = i - name_start;
        if (name_len == 0) {
            i++;
            continue;
        }
        while (i < end && isspace((unsigned char)html[i]))
            i++;
        if (i >= end || html[i] != '=')
            continue;
        i++;
        while (i < end && isspace((unsigned char)html[i]))
            i++;
        if (i >= end)
            break;
        bool is_src = name_len == 3 && prefix_ci(html + name_start, name_len, "src");
        if (html[i] == '"' || html[i] == '\'') {
            char quote = html[i++];
            size_t val_start = i;
            while (i < end && html[i] != quote)
                i++;
            if (i >= end)
                break;
            if (is_src) {
                *value = html + val_start;
                *value_len = i - val_start;
                return true;
            }
            i++;
        } else {
            size_t val_start = i;
            while (i < end && !isspace((unsigned char)html[i]) && html[i] != '>')
                i++;
            if (is_src) {
                *value = html + val_start;
                *value_len = i - val_start;
                return true;
            }
        }
    }
    return false;
}

static void collect_script_urls(const char *html, size_t len, sc_script_list *list)
{
    memset(list, 0, sizeof(*list));
    size_t i = 0;
    while (i + 7 <= len && list->count < SC_CLIENT_ID_MAX_SCRIPTS) {
        if (html[i] != '<' || !prefix_ci(html + i + 1, len - i - 1, "script")) {
            i++;
            continue;
        }
        size_t after = i + 7;
        if (after < len && html[after] != '>' && html[after] != '/' &&
            !isspace((unsigned char)html[after])) {
            i++;
            continue;
        }
        size_t tag_end = after;
        while (tag_end < len && html[tag_end] != '>')
            tag_end++;
        if (tag_end >= len)
            break;
        const char *value = NULL;
        size_t value_len = 0;
        if (find_src_attribute(html, after, tag_end, &value, &value_len)) {
            char url[SC_HTTP_MAX_URL];
            if (normalize_asset_url(value, value_len, url))
                add_script_url(list, url);
        }
        i = tag_end + 1;
    }
}

/* ------------------------------------------------------------------ */
/* HTTP/result mapping                                                  */
/* ------------------------------------------------------------------ */

const char *sc_api_result_name(sc_api_result result)
{
    switch (result) {
    case SC_API_OK:
        return "ok";
    case SC_API_ERR_ARGUMENT:
        return "argument";
    case SC_API_ERR_NOT_FOUND:
        return "not_found";
    case SC_API_ERR_RATE_LIMITED:
        return "rate_limited";
    case SC_API_ERR_SERVICE_UNAVAILABLE:
        return "service_unavailable";
    case SC_API_ERR_UPSTREAM_ERROR:
        return "upstream_error";
    case SC_API_ERR_CLIENT_ID:
        return "client_id_unavailable";
    case SC_API_ERR_NO_MEMORY:
        return "no_memory";
    }
    return "unknown";
}

const char *sc_api_error_code(sc_api_result result)
{
    switch (result) {
    case SC_API_OK:
        return "ok";
    case SC_API_ERR_ARGUMENT:
        return "bad_request";
    case SC_API_ERR_NOT_FOUND:
        return "not_found";
    case SC_API_ERR_RATE_LIMITED:
        return "rate_limited";
    case SC_API_ERR_SERVICE_UNAVAILABLE:
        return "upstream_unavailable";
    case SC_API_ERR_CLIENT_ID:
    case SC_API_ERR_UPSTREAM_ERROR:
    case SC_API_ERR_NO_MEMORY:
        return "upstream_error";
    }
    return "upstream_error";
}

static sc_api_result map_http_status_failure(int http_status, long retry_after,
                                             sc_api_status *status)
{
    if (status) {
        status->status = http_status;
        status->retry_after = 0;
    }
    switch (http_status) {
    case 404:
        return SC_API_ERR_NOT_FOUND;
    case 429:
        if (status)
            status->retry_after = retry_after > 0 ? retry_after : 0;
        return SC_API_ERR_RATE_LIMITED;
    default:
        if (http_status >= 500) {
            if (status)
                status->retry_after = retry_after > 0 ? retry_after : 0;
            return SC_API_ERR_SERVICE_UNAVAILABLE;
        }
        return SC_API_ERR_UPSTREAM_ERROR;
    }
}

static sc_api_result map_http_failure(sc_http_result result, const sc_http_response *response,
                                      sc_api_status *status)
{
    if (status) {
        memset(status, 0, sizeof(*status));
        if (result == SC_HTTP_ERR_STATUS && response)
            status->status = response->status;
    }
    if (result == SC_HTTP_ERR_STATUS && response)
        return map_http_status_failure(response->status, response->retry_after, status);
    switch (result) {
    case SC_HTTP_ERR_ARGUMENT:
    case SC_HTTP_ERR_INVALID_URL:
    case SC_HTTP_ERR_FORBIDDEN_URL:
        return SC_API_ERR_ARGUMENT;
    case SC_HTTP_ERR_TOO_LARGE:
    case SC_HTTP_ERR_ABORTED:
        return SC_API_ERR_UPSTREAM_ERROR;
    case SC_HTTP_ERR_NO_MEMORY:
        return SC_API_ERR_NO_MEMORY;
    default:
        return SC_API_ERR_SERVICE_UNAVAILABLE;
    }
}

/* ------------------------------------------------------------------ */
/* client_id bootstrap                                                  */
/* ------------------------------------------------------------------ */

static sc_api_result fetch_client_id(const sc_http_transport *transport, const char *root,
                                     char out[SC_CLIENT_ID_LEN + 1])
{
    sc_http_request request;
    memset(&request, 0, sizeof(request));
    request.url = SC_CLIENT_ID_PAGE_URL;
    request.purpose = SC_HTTP_PURPOSE_WEB;
    request.max_bytes = SC_CLIENT_ID_PAGE_MAX_BYTES;
    request.connect_timeout_ms = SC_CLIENT_ID_CONNECT_TIMEOUT_MS;
    request.transfer_timeout_ms = SC_CLIENT_ID_TRANSFER_TIMEOUT_MS;
    request.root = root;

    char *page = NULL;
    size_t page_len = 0;
    sc_http_response response;
    memset(&response, 0, sizeof(response));
    sc_http_result hr = sc_http_get_text(transport, &request, &page, &page_len, &response);
    if (hr != SC_HTTP_OK) {
        free(page);
        sc_api_result mapped = map_http_failure(hr, &response, NULL);
        if (mapped == SC_API_ERR_ARGUMENT)
            mapped = SC_API_ERR_CLIENT_ID;
        return mapped;
    }

    sc_script_list scripts;
    collect_script_urls(page, page_len, &scripts);
    free(page);
    page = NULL;
    if (scripts.count == 0)
        return SC_API_ERR_CLIENT_ID;

    sc_api_result last_failure = SC_API_OK;
    bool fetched_any = false;
    for (size_t i = 0; i < scripts.count; ++i) {
        memset(&request, 0, sizeof(request));
        request.url = scripts.urls[i];
        request.purpose = SC_HTTP_PURPOSE_ASSET;
        request.max_bytes = SC_CLIENT_ID_SCRIPT_MAX_BYTES;
        request.connect_timeout_ms = SC_CLIENT_ID_CONNECT_TIMEOUT_MS;
        request.transfer_timeout_ms = SC_CLIENT_ID_TRANSFER_TIMEOUT_MS;
        request.root = root;

        char *script = NULL;
        size_t script_len = 0;
        memset(&response, 0, sizeof(response));
        hr = sc_http_get_text(transport, &request, &script, &script_len, &response);
        if (hr != SC_HTTP_OK) {
            free(script);
            sc_api_result mapped = map_http_failure(hr, &response, NULL);
            if (mapped != SC_API_ERR_ARGUMENT)
                last_failure = mapped;
            continue;
        }
        fetched_any = true;
        bool found = find_client_id(script, script_len, out);
        free(script);
        if (found)
            return SC_API_OK;
    }
    if (!fetched_any && last_failure != SC_API_OK)
        return last_failure;
    return SC_API_ERR_CLIENT_ID;
}

static sc_api_result acquire_client_id(const sc_http_transport *transport, const char *root,
                                       char out[SC_CLIENT_ID_LEN + 1], uint64_t *out_version)
{
    if (!out)
        return SC_API_ERR_ARGUMENT;
    uint64_t wait_seq = 0;
    for (;;) {
        pthread_mutex_lock(&g_cache_mutex);
        if (g_cache_has_id) {
            memcpy(out, g_cache_id, SC_CLIENT_ID_LEN + 1);
            if (out_version)
                *out_version = g_cache_version;
            pthread_mutex_unlock(&g_cache_mutex);
            return SC_API_OK;
        }
        if (!g_cache_fetching) {
            g_cache_fetching = true;
            g_cache_fetch_seq++;
            pthread_mutex_unlock(&g_cache_mutex);
            break;
        }
        wait_seq = g_cache_fetch_seq;
        while (g_cache_fetching && g_cache_fetch_seq == wait_seq)
            pthread_cond_wait(&g_cache_cond, &g_cache_mutex);
        bool completed_without_new_leader =
            !g_cache_fetching && g_cache_fetch_seq == wait_seq;
        if (completed_without_new_leader && !g_cache_has_id) {
            sc_api_result result = g_cache_last_fetch_result;
            pthread_mutex_unlock(&g_cache_mutex);
            return result;
        }
        /* Either an id is now cached (next loop returns it) or another
         * caller started a newer fetch; loop and wait/lead again. */
        pthread_mutex_unlock(&g_cache_mutex);
    }

    char fetched[SC_CLIENT_ID_LEN + 1];
    memset(fetched, 0, sizeof(fetched));
    sc_api_result result = fetch_client_id(transport, root, fetched);
    if (result != SC_API_OK) {
        memset(fetched, 0, sizeof(fetched));
    }

    pthread_mutex_lock(&g_cache_mutex);
    g_cache_fetching = false;
    g_cache_last_fetch_result = result;
    if (result == SC_API_OK) {
        memcpy(g_cache_id, fetched, SC_CLIENT_ID_LEN + 1);
        g_cache_has_id = true;
        g_cache_version++;
    }
    uint64_t version = g_cache_version;
    pthread_cond_broadcast(&g_cache_cond);
    pthread_mutex_unlock(&g_cache_mutex);

    if (result != SC_API_OK)
        return result;
    memcpy(out, fetched, SC_CLIENT_ID_LEN + 1);
    if (out_version)
        *out_version = version;
    return SC_API_OK;
}

sc_api_result sc_get_client_id(const sc_http_transport *transport, const char *root,
                               char out[SC_CLIENT_ID_LEN + 1])
{
    return acquire_client_id(transport, root, out, NULL);
}

/* ------------------------------------------------------------------ */
/* API request construction and retry policy                            */
/* ------------------------------------------------------------------ */

static bool append_char(char *out, size_t out_size, size_t *used, char c)
{
    if (*used + 1 >= out_size)
        return false;
    out[(*used)++] = c;
    return true;
}

static bool append_text(char *out, size_t out_size, size_t *used, const char *text)
{
    size_t len = strlen(text);
    if (*used + len >= out_size)
        return false;
    memcpy(out + *used, text, len);
    *used += len;
    return true;
}

static bool append_encoded(char *out, size_t out_size, size_t *used, const char *text)
{
    static const char hex[] = "0123456789ABCDEF";
    for (const unsigned char *p = (const unsigned char *)text; *p; ++p) {
        unsigned char c = *p;
        bool unreserved = is_ascii_alnum(c) || c == '-' || c == '.' || c == '_' || c == '~';
        if (unreserved) {
            if (!append_char(out, out_size, used, (char)c))
                return false;
        } else {
            if (*used + 3 >= out_size)
                return false;
            out[(*used)++] = '%';
            out[(*used)++] = hex[c >> 4];
            out[(*used)++] = hex[c & 0x0f];
        }
    }
    return true;
}

static bool valid_api_path(const char *path)
{
    if (!path || path[0] != '/')
        return false;
    for (const unsigned char *p = (const unsigned char *)path; *p; ++p) {
        if (*p <= 0x20 || *p >= 0x7f || *p == '?' || *p == '#' || *p == '\\')
            return false;
    }
    return true;
}

static sc_api_result build_api_url(const char *path, const sc_api_param *params,
                                   size_t param_count, const char *client_id,
                                   char *url, size_t url_size)
{
    size_t used = 0;
    if (!append_text(url, url_size, &used, SC_API_BASE_URL) ||
        !append_text(url, url_size, &used, path) ||
        !append_char(url, url_size, &used, '?'))
        return SC_API_ERR_ARGUMENT;
    for (size_t i = 0; i < param_count; ++i) {
        if (!params || !params[i].name || !params[i].value || !params[i].name[0])
            return SC_API_ERR_ARGUMENT;
        if (i > 0 && !append_char(url, url_size, &used, '&'))
            return SC_API_ERR_ARGUMENT;
        if (!append_encoded(url, url_size, &used, params[i].name) ||
            !append_char(url, url_size, &used, '=') ||
            !append_encoded(url, url_size, &used, params[i].value))
            return SC_API_ERR_ARGUMENT;
    }
    if (param_count > 0 && !append_char(url, url_size, &used, '&'))
        return SC_API_ERR_ARGUMENT;
    if (!append_text(url, url_size, &used, "client_id=") ||
        !append_text(url, url_size, &used, client_id))
        return SC_API_ERR_ARGUMENT;
    url[used] = '\0';
    return SC_API_OK;
}

sc_api_result sc_api_get(const sc_http_transport *transport, const char *root,
                         const char *path,
                         const sc_api_param *params, size_t param_count,
                         size_t max_bytes,
                         char **out_body, size_t *out_len,
                         sc_api_status *status)
{
    if (out_body)
        *out_body = NULL;
    if (out_len)
        *out_len = 0;
    if (status) {
        memset(status, 0, sizeof(*status));
        status->result = SC_API_ERR_ARGUMENT;
    }
    if (!out_body || !valid_api_path(path) || (param_count > 0 && !params))
        return SC_API_ERR_ARGUMENT;
    if (max_bytes == 0)
        max_bytes = SC_API_DEFAULT_MAX_BYTES;

    for (int attempt = 0; attempt < 2; ++attempt) {
        char client_id[SC_CLIENT_ID_LEN + 1];
        memset(client_id, 0, sizeof(client_id));
        uint64_t version = 0;
        sc_api_result cr = acquire_client_id(transport, root, client_id, &version);
        if (cr != SC_API_OK) {
            if (status)
                status->result = cr;
            return cr;
        }
        char url[SC_HTTP_MAX_URL];
        sc_api_result br = build_api_url(path, params, param_count, client_id, url, sizeof(url));
        if (br != SC_API_OK) {
            if (status)
                status->result = br;
            return br;
        }

        sc_http_request request;
        memset(&request, 0, sizeof(request));
        request.url = url;
        request.purpose = SC_HTTP_PURPOSE_API;
        request.max_bytes = max_bytes;
        request.root = root;

        char *body = NULL;
        size_t body_len = 0;
        sc_http_response response;
        memset(&response, 0, sizeof(response));
        sc_http_result hr = sc_http_get_text(transport, &request, &body, &body_len, &response);
        if (hr == SC_HTTP_OK) {
            *out_body = body;
            if (out_len)
                *out_len = body_len;
            if (status) {
                status->result = SC_API_OK;
                status->status = response.status;
                status->retry_after = 0;
            }
            return SC_API_OK;
        }
        free(body);
        body = NULL;

        if (hr == SC_HTTP_ERR_STATUS &&
            (response.status == 401 || response.status == 403)) {
            cache_invalidate_version(version);
            if (attempt == 0)
                continue;
            if (status) {
                status->result = SC_API_ERR_SERVICE_UNAVAILABLE;
                status->status = response.status;
                status->retry_after = 0;
            }
            return SC_API_ERR_SERVICE_UNAVAILABLE;
        }
        sc_api_result mapped = map_http_failure(hr, &response, status);
        if (status)
            status->result = mapped;
        return mapped;
    }
    if (status)
        status->result = SC_API_ERR_SERVICE_UNAVAILABLE;
    return SC_API_ERR_SERVICE_UNAVAILABLE;
}
