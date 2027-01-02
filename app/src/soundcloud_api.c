#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "soundcloud_api.h"
#include "json_util.h"

#include <ctype.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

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

typedef uint64_t (*sc_clock_ms_fn)(void);
static _Atomic(sc_clock_ms_fn) g_test_clock_ms;
typedef void *(*sc_calloc_fn)(size_t, size_t);
typedef void (*sc_free_fn)(void *);
static _Atomic(sc_calloc_fn) g_test_calloc;
static _Atomic(sc_free_fn) g_test_free;

void sc_client_id_set_clock_for_tests(uint64_t (*clock_ms)(void))
{
    atomic_store(&g_test_clock_ms, clock_ms);
}

void sc_client_id_set_allocator_for_tests(void *(*calloc_fn)(size_t, size_t),
                                          void (*free_fn)(void *))
{
    atomic_store(&g_test_calloc, calloc_fn);
    atomic_store(&g_test_free, free_fn);
}

static void *client_id_calloc(size_t count, size_t size)
{
    sc_calloc_fn fn = atomic_load(&g_test_calloc);
    return fn ? fn(count, size) : calloc(count, size);
}

static void client_id_free(void *ptr)
{
    sc_free_fn fn = atomic_load(&g_test_free);
    if (fn)
        fn(ptr);
    else
        free(ptr);
}

static uint64_t client_id_now_ms(void)
{
    sc_clock_ms_fn clock_fn = atomic_load(&g_test_clock_ms);
    if (clock_fn)
        return clock_fn();
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint64_t)now.tv_sec * 1000u + (uint64_t)now.tv_nsec / 1000000u;
}

/* Milliseconds left before deadline, clamped to timeout_ms (0 when expired). */
static long budget_timeout_ms(long timeout_ms, uint64_t deadline_ms)
{
    uint64_t now = client_id_now_ms();
    if (now >= deadline_ms)
        return 0;
    uint64_t remaining = deadline_ms - now;
    if (remaining >= (uint64_t)timeout_ms)
        return timeout_ms;
    return (long)remaining;
}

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
    case SC_API_ERR_UNSUPPORTED_URL:
        return "unsupported_url";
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
    case SC_API_ERR_UNAVAILABLE:
        return "unavailable";
    case SC_API_ERR_NO_COVER:
        return "no_cover";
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
    case SC_API_ERR_UNSUPPORTED_URL:
        return "unsupported_url";
    case SC_API_ERR_NOT_FOUND:
        return "not_found";
    case SC_API_ERR_RATE_LIMITED:
        return "rate_limited";
    case SC_API_ERR_SERVICE_UNAVAILABLE:
        return "upstream_unavailable";
    case SC_API_ERR_UNAVAILABLE:
        return "unavailable";
    case SC_API_ERR_NO_COVER:
        return "no_cover";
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
    uint64_t deadline_ms = client_id_now_ms() + (uint64_t)SC_CLIENT_ID_TOTAL_BUDGET_MS;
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
        client_id_free(page);
        sc_api_result mapped = map_http_failure(hr, &response, NULL);
        if (mapped == SC_API_ERR_ARGUMENT)
            mapped = SC_API_ERR_CLIENT_ID;
        return mapped;
    }

    sc_script_list *scripts = client_id_calloc(1, sizeof(*scripts));
    if (!scripts) {
        client_id_free(page);
        return SC_API_ERR_NO_MEMORY;
    }
    collect_script_urls(page, page_len, scripts);
    client_id_free(page);
    page = NULL;
    if (scripts->count == 0) {
        client_id_free(scripts);
        return SC_API_ERR_CLIENT_ID;
    }

    sc_api_result last_failure = SC_API_OK;
    bool fetched_any = false;
    for (size_t i = 0; i < scripts->count; ++i) {
        long script_budget_ms =
            budget_timeout_ms(SC_CLIENT_ID_TRANSFER_TIMEOUT_MS, deadline_ms);
        if (script_budget_ms <= 0)
            break;
        memset(&request, 0, sizeof(request));
        request.url = scripts->urls[i];
        request.purpose = SC_HTTP_PURPOSE_ASSET;
        request.max_bytes = SC_CLIENT_ID_SCRIPT_MAX_BYTES;
        request.connect_timeout_ms = script_budget_ms < SC_CLIENT_ID_CONNECT_TIMEOUT_MS
                                         ? script_budget_ms
                                         : SC_CLIENT_ID_CONNECT_TIMEOUT_MS;
        request.transfer_timeout_ms = script_budget_ms;
        request.root = root;

        char *script = NULL;
        size_t script_len = 0;
        memset(&response, 0, sizeof(response));
        hr = sc_http_get_text(transport, &request, &script, &script_len, &response);
        if (hr != SC_HTTP_OK) {
            client_id_free(script);
            sc_api_result mapped = map_http_failure(hr, &response, NULL);
            if (mapped != SC_API_ERR_ARGUMENT)
                last_failure = mapped;
            continue;
        }
        fetched_any = true;
        bool found = find_client_id(script, script_len, out);
        client_id_free(script);
        if (found) {
            client_id_free(scripts);
            return SC_API_OK;
        }
    }
    client_id_free(scripts);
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

/* ------------------------------------------------------------------ */
/* Search and resolve normalization (S4)                                */
/* ------------------------------------------------------------------ */

static void set_api_status_error(sc_api_status *status, sc_api_result result)
{
    if (!status)
        return;
    memset(status, 0, sizeof(*status));
    status->result = result;
}

void sc_track_free(sc_track *track)
{
    if (!track)
        return;
    free(track->title);
    free(track->artist);
    free(track->permalink);
    memset(track, 0, sizeof(*track));
}

void sc_page_free(sc_page *page)
{
    if (!page)
        return;
    for (size_t i = 0; i < page->count; ++i)
        sc_track_free(&page->items[i]);
    free(page->items);
    memset(page, 0, sizeof(*page));
}

static bool is_ascii_space(char c)
{
    return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}

/* Strict UTF-8 (no overlongs, surrogates or values above U+10FFFF). */
static bool utf8_valid_count(const char *text, size_t len, size_t *out_chars)
{
    size_t i = 0;
    size_t chars = 0;
    const unsigned char *s = (const unsigned char *)text;
    while (i < len) {
        unsigned char c = s[i];
        if (c < 0x80) {
            i++;
        } else if (c >= 0xC2 && c <= 0xDF) {
            if (i + 1 >= len || (s[i + 1] & 0xC0) != 0x80)
                return false;
            i += 2;
        } else if (c == 0xE0) {
            if (i + 2 >= len || s[i + 1] < 0xA0 || s[i + 1] > 0xBF ||
                (s[i + 2] & 0xC0) != 0x80)
                return false;
            i += 3;
        } else if ((c >= 0xE1 && c <= 0xEC) || (c >= 0xEE && c <= 0xEF)) {
            if (i + 2 >= len || (s[i + 1] & 0xC0) != 0x80 ||
                (s[i + 2] & 0xC0) != 0x80)
                return false;
            i += 3;
        } else if (c == 0xED) {
            if (i + 2 >= len || s[i + 1] < 0x80 || s[i + 1] > 0x9F ||
                (s[i + 2] & 0xC0) != 0x80)
                return false;
            i += 3;
        } else if (c == 0xF0) {
            if (i + 3 >= len || s[i + 1] < 0x90 || s[i + 1] > 0xBF ||
                (s[i + 2] & 0xC0) != 0x80 || (s[i + 3] & 0xC0) != 0x80)
                return false;
            i += 4;
        } else if (c >= 0xF1 && c <= 0xF3) {
            if (i + 3 >= len || (s[i + 1] & 0xC0) != 0x80 ||
                (s[i + 2] & 0xC0) != 0x80 || (s[i + 3] & 0xC0) != 0x80)
                return false;
            i += 4;
        } else if (c == 0xF4) {
            if (i + 3 >= len || s[i + 1] < 0x80 || s[i + 1] > 0x8F ||
                (s[i + 2] & 0xC0) != 0x80 || (s[i + 3] & 0xC0) != 0x80)
                return false;
            i += 4;
        } else {
            return false;
        }
        chars++;
    }
    if (out_chars)
        *out_chars = chars;
    return true;
}

static bool parse_offset_value(const char *text, uint64_t *out)
{
    if (!text || !text[0])
        return false;
    uint64_t value = 0;
    for (const char *p = text; *p; ++p) {
        if (*p < '0' || *p > '9')
            return false;
        unsigned digit = (unsigned)(*p - '0');
        if (value > (UINT64_MAX - digit) / 10)
            return false;
        value = value * 10 + digit;
    }
    if (value > SC_SEARCH_MAX_OFFSET)
        return false;
    *out = value;
    return true;
}

static char *dup_cstring_range(const char *text, size_t len)
{
    char *copy = malloc(len + 1);
    if (!copy)
        return NULL;
    memcpy(copy, text, len);
    copy[len] = '\0';
    return copy;
}

static bool json_nonempty_string(const json_val *value)
{
    return value && value->type == JV_STR && value->str && value->str[0];
}

static bool json_starts_https(const json_val *value)
{
    if (!value || value->type != JV_STR || !value->str)
        return false;
    const char *url = value->str;
    size_t len = strlen(url);
    if (len <= 8)
        return false;
    static const char prefix[] = "https://";
    for (size_t i = 0; i < 8; ++i)
        if (ascii_lower(url[i]) != prefix[i])
            return false;
    for (size_t i = 8; i < len; ++i) {
        unsigned char c = (unsigned char)url[i];
        if (c <= 0x20 || c == 0x7f)
            return false;
    }
    return true;
}

/* Extracts the exact decimal id from either a JSON integer token or a JSON
 * string. The raw token range is used so integers above 2^53 keep all digits. */
static bool extract_track_id(const json_val *value, char out[SC_TRACK_ID_MAX + 1])
{
    if (!value)
        return false;
    const char *raw = NULL;
    size_t len = 0;
    if (value->type == JV_NUM) {
        if (!value->start || !value->end || value->end <= value->start)
            return false;
        raw = value->start;
        len = (size_t)(value->end - value->start);
    } else if (value->type == JV_STR) {
        raw = value->str;
        len = raw ? strlen(raw) : 0;
    } else {
        return false;
    }
    if (len == 0 || len > SC_TRACK_ID_MAX)
        return false;
    for (size_t i = 0; i < len; ++i)
        if (raw[i] < '0' || raw[i] > '9')
            return false;
    if (len > 1 && raw[0] == '0')
        return false;
    memcpy(out, raw, len);
    out[len] = '\0';
    return true;
}

static bool text_equals_ci(const char *text, const char *needle)
{
    if (!text)
        return false;
    size_t len = strlen(needle);
    if (strlen(text) != len)
        return false;
    for (size_t i = 0; i < len; ++i)
        if (ascii_lower(text[i]) != ascii_lower(needle[i]))
            return false;
    return true;
}

static bool text_contains_ci(const char *text, const char *needle)
{
    if (!text)
        return false;
    size_t nlen = strlen(needle);
    if (nlen == 0)
        return true;
    for (const char *p = text; *p; ++p) {
        size_t i = 0;
        while (i < nlen && p[i] &&
               ascii_lower(p[i]) == ascii_lower(needle[i]))
            i++;
        if (i == nlen)
            return true;
    }
    return false;
}

static bool json_bool_true(const json_val *object, const char *key)
{
    const json_val *value = json_get(object, key);
    return value && value->type == JV_BOOL && value->boolean;
}

static const json_val *transcoding_format(const json_val *transcoding)
{
    const json_val *format = json_get(transcoding, "format");
    return format && format->type == JV_OBJ ? format : NULL;
}

static bool value_mentions_encryption(const json_val *value)
{
    if (!value)
        return false;
    switch (value->type) {
    case JV_BOOL:
        return value->boolean;
    case JV_STR:
        return text_contains_ci(value->str, "ctr") ||
               text_contains_ci(value->str, "cbc") ||
               text_contains_ci(value->str, "aes") ||
               text_contains_ci(value->str, "encrypt") ||
               text_contains_ci(value->str, "drm") ||
               text_contains_ci(value->str, "widevine") ||
               text_contains_ci(value->str, "fairplay");
    case JV_OBJ:
        for (int i = 0; i < value->count; ++i)
            if (value_mentions_encryption(&value->children[i]))
                return true;
        return false;
    case JV_ARR:
        for (int i = 0; i < value->count; ++i)
            if (value_mentions_encryption(&value->children[i]))
                return true;
        return false;
    default:
        return false;
    }
}

static bool protocol_is_drm(const char *protocol)
{
    if (!protocol)
        return false;
    if (prefix_ci(protocol, strlen(protocol), "ctr-") ||
        prefix_ci(protocol, strlen(protocol), "cbc-"))
        return true;
    if (text_equals_ci(protocol, "ctr") || text_equals_ci(protocol, "cbc"))
        return true;
    return text_contains_ci(protocol, "drm") ||
           text_contains_ci(protocol, "encrypt") ||
           text_contains_ci(protocol, "widevine") ||
           text_contains_ci(protocol, "fairplay");
}

static bool transcoding_is_drm(const json_val *transcoding)
{
    if (json_bool_true(transcoding, "encrypted") ||
        json_bool_true(transcoding, "drm") ||
        json_bool_true(transcoding, "is_drm"))
        return true;
    if (value_mentions_encryption(json_get(transcoding, "encrypted")) ||
        value_mentions_encryption(json_get(transcoding, "encryption")) ||
        value_mentions_encryption(json_get(transcoding, "drm")))
        return true;
    const json_val *url = json_get(transcoding, "url");
    if (url && url->type == JV_STR && text_contains_ci(url->str, "/encrypted"))
        return true;
    const json_val *format = transcoding_format(transcoding);
    if (!format)
        return false;
    const json_val *protocol = json_get(format, "protocol");
    const json_val *mime = json_get(format, "mime_type");
    if (value_mentions_encryption(json_get(format, "encryption")))
        return true;
    const char *protocol_str = protocol && protocol->type == JV_STR ? protocol->str : NULL;
    const char *mime_str = mime && mime->type == JV_STR ? mime->str : NULL;
    return protocol_is_drm(protocol_str) ||
           text_contains_ci(mime_str, "drm") ||
           text_contains_ci(mime_str, "encrypt") ||
           text_contains_ci(mime_str, "widevine") ||
           text_contains_ci(mime_str, "fairplay") ||
           text_contains_ci(mime_str, "enca");
}

static bool transcoding_is_aac_hls(const json_val *transcoding)
{
    const json_val *format = transcoding_format(transcoding);
    if (!format)
        return false;
    const json_val *protocol = json_get(format, "protocol");
    const json_val *mime = json_get(format, "mime_type");
    return protocol && protocol->type == JV_STR &&
           text_equals_ci(protocol->str, "hls") &&
           mime && mime->type == JV_STR &&
           text_contains_ci(mime->str, "mp4a.40.2");
}

static const char *track_unavailable_reason(const json_val *track)
{
    const json_val *policy = json_get(track, "policy");
    if (policy && policy->type == JV_STR && policy->str &&
        !strcmp(policy->str, "BLOCK"))
        return "blocked";
    const json_val *streamable = json_get(track, "streamable");
    if (streamable && streamable->type == JV_BOOL && !streamable->boolean)
        return "blocked";

    const json_val *media = json_get(track, "media");
    const json_val *transcodings =
        media && media->type == JV_OBJ ? json_get(media, "transcodings") : NULL;
    if (!transcodings || transcodings->type != JV_ARR || transcodings->count == 0)
        return "no_audio";

    size_t total = 0;
    size_t drm_count = 0;
    size_t snipped_count = 0;
    for (int i = 0; i < transcodings->count; ++i) {
        const json_val *transcoding = &transcodings->children[i];
        if (transcoding->type != JV_OBJ)
            continue;
        total++;
        bool snipped = false;
        const json_val *snipped_val = json_get(transcoding, "snipped");
        if (snipped_val && snipped_val->type == JV_BOOL && snipped_val->boolean)
            snipped = true;
        if (snipped)
            snipped_count++;
        if (transcoding_is_drm(transcoding))
            drm_count++;
        if (transcoding_is_aac_hls(transcoding) && !snipped && !transcoding_is_drm(transcoding))
            return NULL;
    }
    if (total == 0)
        return "no_audio";
    if (drm_count == total)
        return "drm";
    if (snipped_count == total)
        return "preview_only";
    return "no_audio";
}

static bool normalize_track(const json_val *object, sc_track *out, sc_api_result *error)
{
    memset(out, 0, sizeof(*out));
    *error = SC_API_ERR_UPSTREAM_ERROR;
    if (!object || object->type != JV_OBJ)
        return false;
    if (!extract_track_id(json_get(object, "id"), out->id))
        return false;

    const json_val *title = json_get(object, "title");
    const json_val *user = json_get(object, "user");
    const json_val *username = user && user->type == JV_OBJ ? json_get(user, "username") : NULL;
    const json_val *permalink = json_get(object, "permalink_url");
    if (!json_nonempty_string(title) || !json_nonempty_string(username) ||
        !json_starts_https(permalink))
        return false;

    const json_val *duration = json_get(object, "duration");
    if (!duration || duration->type != JV_NUM || !(duration->num >= 0.0) ||
        duration->num > 9.0e15)
        return false;
    int64_t duration_ms = (int64_t)duration->num;
    if ((double)duration_ms != duration->num)
        return false;

    char *title_copy = dup_cstring_range(title->str, strlen(title->str));
    char *artist_copy = dup_cstring_range(username->str, strlen(username->str));
    char *permalink_copy = dup_cstring_range(permalink->str, strlen(permalink->str));
    if (!title_copy || !artist_copy || !permalink_copy) {
        free(title_copy);
        free(artist_copy);
        free(permalink_copy);
        *error = SC_API_ERR_NO_MEMORY;
        return false;
    }
    out->title = title_copy;
    out->artist = artist_copy;
    out->permalink = permalink_copy;
    out->duration_ms = duration_ms;
    out->has_cover = json_starts_https(json_get(object, "artwork_url"));
    out->unavailable_reason = track_unavailable_reason(object);
    *error = SC_API_OK;
    return true;
}

static bool parse_next_offset(const char *href, uint64_t current_offset, bool *has_next,
                              uint64_t *next_offset)
{
    *has_next = false;
    *next_offset = 0;
    if (!href)
        return true;
    const char *fragment = strchr(href, '#');
    const char *question = strchr(href, '?');
    if (!question || (fragment && fragment < question))
        return true;
    const char *cursor = question + 1;
    while (*cursor) {
        const char *end = cursor;
        while (*end && *end != '&' && *end != '#')
            end++;
        const char *eq = memchr(cursor, '=', (size_t)(end - cursor));
        if (eq && (size_t)(eq - cursor) == 6 && !memcmp(cursor, "offset", 6)) {
            const char *value = eq + 1;
            size_t value_len = (size_t)(end - value);
            if (value_len == 0 || value_len > 20)
                return true;
            char buffer[21];
            memcpy(buffer, value, value_len);
            buffer[value_len] = '\0';
            uint64_t parsed = 0;
            if (parse_offset_value(buffer, &parsed) && parsed > current_offset) {
                *has_next = true;
                *next_offset = parsed;
            }
            return true;
        }
        if (*end != '&')
            return true;
        cursor = end + 1;
    }
    return true;
}

static bool parse_json_document(const char *body, size_t body_len, json_val *doc)
{
    memset(doc, 0, sizeof(*doc));
    if (!body || strlen(body) != body_len)
        return false;
    const char *end = json_value(doc, body);
    if (!end) {
        json_free(doc);
        memset(doc, 0, sizeof(*doc));
        return false;
    }
    while (*end == ' ' || *end == '\t' || *end == '\r' || *end == '\n')
        ++end;
    if (*end) {
        json_free(doc);
        memset(doc, 0, sizeof(*doc));
        return false;
    }
    return true;
}

static sc_api_result parse_search_page(const char *body, size_t body_len,
                                       uint64_t current_offset, sc_page *out_page)
{
    json_val doc;
    if (!parse_json_document(body, body_len, &doc))
        return SC_API_ERR_UPSTREAM_ERROR;
    if (doc.type != JV_OBJ) {
        json_free(&doc);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    const json_val *collection = json_get(&doc, "collection");
    if (!collection || collection->type != JV_ARR) {
        json_free(&doc);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    if (collection->count > 0) {
        out_page->items = calloc((size_t)collection->count, sizeof(*out_page->items));
        if (!out_page->items) {
            json_free(&doc);
            return SC_API_ERR_NO_MEMORY;
        }
    }
    size_t count = 0;
    for (int i = 0; i < collection->count; ++i) {
        const json_val *entry = &collection->children[i];
        if (!entry || entry->type != JV_OBJ)
            continue;
        const json_val *kind = json_get(entry, "kind");
        if (!kind || kind->type != JV_STR || !kind->str || strcmp(kind->str, "track") != 0)
            continue;
        sc_api_result track_error = SC_API_OK;
        if (!normalize_track(entry, &out_page->items[count], &track_error)) {
            out_page->count = count + 1;
            sc_page_free(out_page);
            json_free(&doc);
            return track_error;
        }
        count++;
    }
    out_page->count = count;
    const json_val *next_href = json_get(&doc, "next_href");
    if (next_href && next_href->type == JV_STR && next_href->str)
        parse_next_offset(next_href->str, current_offset, &out_page->has_next_offset,
                          &out_page->next_offset);
    json_free(&doc);
    return SC_API_OK;
}

sc_api_result sc_search_tracks(const sc_http_transport *transport, const char *root,
                               const char *query, const char *offset,
                               sc_page *out_page, sc_api_status *status)
{
    if (out_page)
        memset(out_page, 0, sizeof(*out_page));
    set_api_status_error(status, SC_API_ERR_ARGUMENT);
    if (!out_page || !query)
        return SC_API_ERR_ARGUMENT;

    size_t query_len = strlen(query);
    size_t begin = 0;
    while (begin < query_len && is_ascii_space(query[begin]))
        begin++;
    size_t end = query_len;
    while (end > begin && is_ascii_space(query[end - 1]))
        end--;
    if (end == begin)
        return SC_API_ERR_ARGUMENT;
    size_t trimmed_len = end - begin;
    size_t chars = 0;
    if (!utf8_valid_count(query + begin, trimmed_len, &chars) || chars == 0 ||
        chars > SC_SEARCH_QUERY_MAX_CHARS)
        return SC_API_ERR_ARGUMENT;

    uint64_t offset_value = 0;
    if (offset) {
        if (!parse_offset_value(offset, &offset_value))
            return SC_API_ERR_ARGUMENT;
    }
    char offset_text[24];
    snprintf(offset_text, sizeof(offset_text), "%llu",
             (unsigned long long)offset_value);

    char *trimmed = dup_cstring_range(query + begin, trimmed_len);
    if (!trimmed) {
        set_api_status_error(status, SC_API_ERR_NO_MEMORY);
        return SC_API_ERR_NO_MEMORY;
    }
    char limit_text[16];
    snprintf(limit_text, sizeof(limit_text), "%u", SC_SEARCH_LIMIT);
    sc_api_param params[] = {
        {"q", trimmed},
        {"offset", offset_text},
        {"limit", limit_text},
        {"linked_partitioning", "1"},
    };
    char *body = NULL;
    size_t body_len = 0;
    sc_api_status local_status;
    sc_api_status *use_status = status ? status : &local_status;
    sc_api_result result = sc_api_get(transport, root, "/search/tracks", params, 4, 0,
                                      &body, &body_len, use_status);
    free(trimmed);
    if (result != SC_API_OK) {
        free(body);
        return result;
    }
    result = parse_search_page(body, body_len, offset_value, out_page);
    free(body);
    if (result != SC_API_OK)
        sc_page_free(out_page);
    if (status)
        status->result = result;
    return result;
}

static bool valid_url_segment(const char *segment, size_t len)
{
    if (len == 0)
        return false;
    if ((len == 1 && segment[0] == '.') ||
        (len == 2 && segment[0] == '.' && segment[1] == '.'))
        return false;
    for (size_t i = 0; i < len; ++i) {
        unsigned char c = (unsigned char)segment[i];
        if (c <= 0x20 || c == 0x7f || c == '/' || c == '\\' || c == '%')
            return false;
    }
    return true;
}

static int hex_value(char c)
{
    if (c >= '0' && c <= '9')
        return c - '0';
    if (c >= 'a' && c <= 'f')
        return c - 'a' + 10;
    if (c >= 'A' && c <= 'F')
        return c - 'A' + 10;
    return -1;
}

static bool decoded_key_is_secret(const char *key, size_t len)
{
    char decoded[64];
    size_t used = 0;
    for (size_t i = 0; i < len && used + 1 < sizeof(decoded); ++i) {
        char c = key[i];
        if (c == '%' && i + 2 < len) {
            int hi = hex_value(key[i + 1]);
            int lo = hex_value(key[i + 2]);
            if (hi >= 0 && lo >= 0) {
                decoded[used++] = (char)((hi << 4) | lo);
                i += 2;
                continue;
            }
        } else if (c == '+') {
            c = ' ';
        }
        decoded[used++] = c;
    }
    decoded[used] = '\0';
    return text_equals_ci(decoded, "secret_token") ||
           text_equals_ci(decoded, "secret-token") ||
           text_equals_ci(decoded, "secret");
}

static bool query_has_secret_token(const char *query, const char *query_end)
{
    const char *cursor = query;
    while (cursor < query_end) {
        const char *part_end = cursor;
        while (part_end < query_end && *part_end != '&')
            part_end++;
        const char *eq = memchr(cursor, '=', (size_t)(part_end - cursor));
        size_t key_len = eq ? (size_t)(eq - cursor) : (size_t)(part_end - cursor);
        if (decoded_key_is_secret(cursor, key_len))
            return true;
        if (part_end >= query_end)
            break;
        cursor = part_end + 1;
    }
    return false;
}

static bool normalize_track_url(const char *input, char *out, size_t out_size)
{
    if (!input || !input[0])
        return false;
    size_t len = strlen(input);
    if (len < 8 || len > 1024)
        return false;
    size_t chars = 0;
    if (!utf8_valid_count(input, len, &chars))
        return false;
    for (size_t i = 0; i < len; ++i) {
        unsigned char c = (unsigned char)input[i];
        if (c <= 0x20 || c == 0x7f)
            return false;
    }
    if (!prefix_ci(input, 8, "https://"))
        return false;
    const char *authority = input + 8;
    const char *cursor = authority;
    while (*cursor && *cursor != '/' && *cursor != '?' && *cursor != '#')
        cursor++;
    size_t authority_len = (size_t)(cursor - authority);
    bool host_ok =
        (authority_len == strlen("soundcloud.com") &&
         prefix_ci(authority, authority_len, "soundcloud.com")) ||
        (authority_len == strlen("www.soundcloud.com") &&
         prefix_ci(authority, authority_len, "www.soundcloud.com"));
    if (!host_ok)
        return false;
    if (*cursor != '/')
        return false;

    const char *path = cursor;
    const char *path_end = path;
    while (*path_end && *path_end != '?' && *path_end != '#')
        path_end++;
    size_t path_len = (size_t)(path_end - path);
    if (path_len > 1 && path[path_len - 1] == '/')
        path_len--;
    if (path_len < 2 || path[0] != '/')
        return false;
    const char *slash = memchr(path + 1, '/', path_len - 1);
    if (!slash)
        return false; /* profile or root, not a track */
    size_t user_len = (size_t)(slash - (path + 1));
    const char *slug = slash + 1;
    const char *path_stop = path + path_len;
    size_t slug_len = (size_t)(path_stop - slug);
    if (user_len == 0 || slug_len == 0)
        return false;
    if (memchr(slug, '/', slug_len))
        return false; /* sets/playlists, extra or secret path segments */
    if (!valid_url_segment(path + 1, user_len) || !valid_url_segment(slug, slug_len))
        return false;
    if (slug_len == strlen("sets")) {
        char lower[5];
        for (size_t i = 0; i < 4; ++i)
            lower[i] = ascii_lower(slug[i]);
        lower[4] = '\0';
        if (!strcmp(lower, "sets"))
            return false;
    }

    if (*path_end == '?') {
        const char *query = path_end + 1;
        const char *query_end = query;
        while (*query_end && *query_end != '#')
            query_end++;
        if (query_has_secret_token(query, query_end))
            return false;
    }

    int written = snprintf(out, out_size, "https://soundcloud.com/%.*s/%.*s",
                           (int)user_len, path + 1, (int)slug_len, slug);
    if (written < 0 || (size_t)written >= out_size ||
        (size_t)written > SC_RESOLVE_URL_MAX)
        return false;
    return true;
}

static sc_api_result parse_resolve_track(const char *body, size_t body_len, sc_track *out_track)
{
    json_val doc;
    if (!parse_json_document(body, body_len, &doc))
        return SC_API_ERR_UPSTREAM_ERROR;
    if (doc.type != JV_OBJ) {
        json_free(&doc);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    const json_val *kind = json_get(&doc, "kind");
    if (!kind || kind->type != JV_STR || !kind->str) {
        json_free(&doc);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    if (strcmp(kind->str, "track") != 0) {
        json_free(&doc);
        return SC_API_ERR_UNSUPPORTED_URL;
    }
    sc_api_result result = SC_API_OK;
    bool ok = normalize_track(&doc, out_track, &result);
    json_free(&doc);
    if (!ok) {
        sc_track_free(out_track);
        return result;
    }
    return SC_API_OK;
}

sc_api_result sc_resolve_track(const sc_http_transport *transport, const char *root,
                               const char *url, sc_track *out_track,
                               sc_api_status *status)
{
    if (out_track)
        memset(out_track, 0, sizeof(*out_track));
    set_api_status_error(status, SC_API_ERR_ARGUMENT);
    if (!out_track)
        return SC_API_ERR_ARGUMENT;
    char canonical[SC_RESOLVE_URL_MAX + 1];
    if (!normalize_track_url(url, canonical, sizeof(canonical))) {
        if (status)
            status->result = SC_API_ERR_UNSUPPORTED_URL;
        return SC_API_ERR_UNSUPPORTED_URL;
    }
    sc_api_param params[] = {{"url", canonical}};
    char *body = NULL;
    size_t body_len = 0;
    sc_api_status local_status;
    sc_api_status *use_status = status ? status : &local_status;
    sc_api_result result = sc_api_get(transport, root, "/resolve", params, 1, 0,
                                      &body, &body_len, use_status);
    if (result != SC_API_OK) {
        free(body);
        return result;
    }
    result = parse_resolve_track(body, body_len, out_track);
    free(body);
    if (result != SC_API_OK)
        sc_track_free(out_track);
    if (status)
        status->result = result;
    return result;
}

/* ------------------------------------------------------------------ */
/* Transcoding selection, prepare and cover (S5)                       */
/* ------------------------------------------------------------------ */

void sc_transcoding_reset(sc_transcoding *transcoding)
{
    if (!transcoding)
        return;
    memset(transcoding, 0, sizeof(*transcoding));
}

void sc_prepared_track_free(sc_prepared_track *prepared)
{
    if (!prepared)
        return;
    sc_track_free(&prepared->track);
    sc_transcoding_reset(&prepared->transcoding);
    prepared->unavailable_reason = NULL;
}

void sc_cover_free(sc_cover_image *cover)
{
    if (!cover)
        return;
    free(cover->data);
    memset(cover, 0, sizeof(*cover));
}

static void set_status_error_code(sc_api_status *status, sc_api_result result)
{
    if (!status)
        return;
    status->result = result;
}

static bool valid_track_id_arg(const char *id)
{
    if (!id)
        return false;
    size_t len = strlen(id);
    if (len == 0 || len > SC_TRACK_ID_MAX)
        return false;
    for (size_t i = 0; i < len; ++i)
        if (id[i] < '0' || id[i] > '9')
            return false;
    if (len > 1 && id[0] == '0')
        return false;
    return true;
}

static bool copy_exact_field(char *dst, size_t dst_size, const char *src)
{
    if (!dst || dst_size == 0)
        return false;
    dst[0] = '\0';
    if (!src)
        return false;
    size_t len = strlen(src);
    if (len == 0 || len >= dst_size)
        return false;
    memcpy(dst, src, len + 1);
    return true;
}

static void copy_truncated_field(char *dst, size_t dst_size, const char *src)
{
    if (!dst || dst_size == 0)
        return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t len = strlen(src);
    if (len >= dst_size)
        len = dst_size - 1;
    memcpy(dst, src, len);
    dst[len] = '\0';
}

static bool transcoding_is_snipped(const json_val *transcoding)
{
    if (json_bool_true(transcoding, "snipped"))
        return true;
    const json_val *url = json_get(transcoding, "url");
    return url && url->type == JV_STR && url->str &&
           text_contains_ci(url->str, "/preview/");
}

/* Accepts only https://api-v2.soundcloud.com/media/... with no query,
 * fragment, userinfo or explicit port, and returns the API path. */
static bool transcoding_api_path(const char *url, char *path, size_t path_size)
{
    static const char host_prefix[] = "https://api-v2.soundcloud.com";
    if (!url || !path || path_size == 0)
        return false;
    size_t url_len = strlen(url);
    size_t prefix_len = sizeof(host_prefix) - 1;
    if (url_len <= prefix_len || url_len >= SC_HTTP_MAX_URL)
        return false;
    if (!prefix_ci(url, url_len, host_prefix))
        return false;
    const char *rest = url + prefix_len;
    if (strncmp(rest, "/media/", 7) != 0 || rest[7] == '\0')
        return false;
    if (!valid_api_path(rest))
        return false;
    if (strlen(rest) >= path_size)
        return false;
    strcpy(path, rest);
    return true;
}

/* aac_<n>k preset (case-insensitive); abr_* and other presets are ignored.
 * rank: 3 for aac_160k, 2 for aac_96k, 1 for any other aac_<n>k. */
static bool parse_aac_preset(const char *preset, uint32_t *out_bitrate, int *out_rank)
{
    if (!preset)
        return false;
    size_t len = strlen(preset);
    if (len < 6 || len >= SC_TRANSCODING_PRESET_MAX)
        return false;
    if (ascii_lower(preset[0]) != 'a' || ascii_lower(preset[1]) != 'a' ||
        ascii_lower(preset[2]) != 'c' || preset[3] != '_')
        return false;
    size_t i = 4;
    uint32_t value = 0;
    size_t digits = 0;
    while (i < len && isdigit((unsigned char)preset[i])) {
        if (digits >= 6)
            return false;
        value = value * 10 + (uint32_t)(preset[i] - '0');
        digits++;
        i++;
    }
    if (digits == 0 || value == 0 || i + 1 != len || ascii_lower(preset[i]) != 'k')
        return false;
    if (out_bitrate)
        *out_bitrate = value;
    if (out_rank)
        *out_rank = value == 160 ? 3 : (value == 96 ? 2 : 1);
    return true;
}

static bool policy_blocks_track(const json_val *track)
{
    const json_val *policy = json_get(track, "policy");
    if (policy && policy->type == JV_STR && policy->str) {
        if (text_equals_ci(policy->str, "BLOCK") ||
            text_equals_ci(policy->str, "GEO_BLOCK") ||
            text_equals_ci(policy->str, "GO_PLUS"))
            return true;
    }
    const json_val *streamable = json_get(track, "streamable");
    if (streamable && streamable->type == JV_BOOL && !streamable->boolean)
        return true;
    return json_bool_true(track, "geo_blocked") || json_bool_true(track, "go_plus");
}

static bool transcoding_duration_ms(const json_val *transcoding, int64_t fallback,
                                    int64_t *out)
{
    const json_val *duration = json_get(transcoding, "duration");
    if (duration && duration->type == JV_NUM && duration->num >= 0.0 &&
        duration->num <= 9.0e15) {
        int64_t value = (int64_t)duration->num;
        if ((double)value == duration->num) {
            *out = value;
            return true;
        }
    }
    if (fallback < 0)
        return false;
    *out = fallback;
    return true;
}

/* Returns NULL when a transcoding was selected and written to *out; otherwise
 * returns the stable unavailableReason token. *out is zeroed in both cases. */
static const char *select_transcoding_from_doc(const json_val *track,
                                               int64_t track_duration_ms,
                                               sc_transcoding *out)
{
    memset(out, 0, sizeof(*out));
    if (!track || track->type != JV_OBJ)
        return "no_audio";
    if (policy_blocks_track(track))
        return "blocked";

    const json_val *media = json_get(track, "media");
    const json_val *transcodings =
        media && media->type == JV_OBJ ? json_get(media, "transcodings") : NULL;
    if (!transcodings || transcodings->type != JV_ARR || transcodings->count == 0)
        return "no_audio";

    size_t total = 0;
    size_t drm_count = 0;
    size_t snipped_count = 0;
    bool have_best = false;
    sc_transcoding best;
    memset(&best, 0, sizeof(best));
    int best_rank = 0;

    for (int i = 0; i < transcodings->count; ++i) {
        const json_val *transcoding = &transcodings->children[i];
        if (!transcoding || transcoding->type != JV_OBJ)
            continue;
        total++;
        bool snipped = transcoding_is_snipped(transcoding);
        bool drm = transcoding_is_drm(transcoding);
        if (snipped)
            snipped_count++;
        if (drm)
            drm_count++;
        if (snipped || drm)
            continue;
        if (!transcoding_is_aac_hls(transcoding))
            continue;

        const json_val *url_val = json_get(transcoding, "url");
        const json_val *preset_val = json_get(transcoding, "preset");
        const json_val *quality_val = json_get(transcoding, "quality");
        const json_val *format = transcoding_format(transcoding);
        const json_val *protocol_val = format ? json_get(format, "protocol") : NULL;
        const json_val *mime_val = format ? json_get(format, "mime_type") : NULL;
        if (!url_val || url_val->type != JV_STR || !url_val->str ||
            !preset_val || preset_val->type != JV_STR || !preset_val->str ||
            !protocol_val || protocol_val->type != JV_STR || !protocol_val->str ||
            !mime_val || mime_val->type != JV_STR || !mime_val->str)
            continue;

        uint32_t bitrate = 0;
        int rank = 0;
        if (!parse_aac_preset(preset_val->str, &bitrate, &rank))
            continue;
        char path[SC_HTTP_MAX_URL];
        if (!transcoding_api_path(url_val->str, path, sizeof(path)))
            continue;

        sc_transcoding candidate;
        memset(&candidate, 0, sizeof(candidate));
        if (!copy_exact_field(candidate.url, sizeof(candidate.url), url_val->str) ||
            !copy_exact_field(candidate.preset, sizeof(candidate.preset),
                              preset_val->str) ||
            !copy_exact_field(candidate.protocol, sizeof(candidate.protocol),
                              protocol_val->str) ||
            !copy_exact_field(candidate.mime_type, sizeof(candidate.mime_type),
                              mime_val->str))
            continue;
        if (quality_val && quality_val->type == JV_STR && quality_val->str)
            copy_truncated_field(candidate.quality, sizeof(candidate.quality),
                                 quality_val->str);
        candidate.bitrate_kbps = bitrate;
        if (!transcoding_duration_ms(transcoding, track_duration_ms,
                                     &candidate.duration_ms))
            continue;
        candidate.has_init_known = false;
        candidate.has_init = false;

        bool better = !have_best || rank > best_rank ||
                      (rank == best_rank && rank == 1 &&
                       bitrate > best.bitrate_kbps);
        if (better) {
            best = candidate;
            best_rank = rank;
            have_best = true;
        }
    }

    if (have_best) {
        *out = best;
        return NULL;
    }
    if (total == 0)
        return "no_audio";
    if (drm_count == total)
        return "drm";
    if (snipped_count == total)
        return "preview_only";
    return "no_audio";
}


sc_api_result sc_select_transcoding(const char *details_json, size_t details_len,
                                    sc_transcoding *out_transcoding,
                                    const char **out_unavailable_reason)
{
    if (out_unavailable_reason)
        *out_unavailable_reason = NULL;
    if (out_transcoding)
        sc_transcoding_reset(out_transcoding);
    if (!details_json || !out_transcoding)
        return SC_API_ERR_ARGUMENT;

    json_val doc;
    if (!parse_json_document(details_json, details_len, &doc))
        return SC_API_ERR_UPSTREAM_ERROR;
    if (doc.type != JV_OBJ) {
        json_free(&doc);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    sc_track track;
    sc_api_result track_result = SC_API_OK;
    if (!normalize_track(&doc, &track, &track_result)) {
        json_free(&doc);
        return track_result;
    }
    int64_t duration_ms = track.duration_ms;
    sc_track_free(&track);

    const char *reason = select_transcoding_from_doc(&doc, duration_ms, out_transcoding);
    json_free(&doc);
    if (reason) {
        sc_transcoding_reset(out_transcoding);
        if (out_unavailable_reason)
            *out_unavailable_reason = reason;
        return SC_API_ERR_UNAVAILABLE;
    }
    return SC_API_OK;
}

sc_api_result sc_prepare_track(const sc_http_transport *transport, const char *root,
                               const char *id, sc_prepared_track *out_prepared,
                               sc_api_status *status)
{
    if (out_prepared)
        memset(out_prepared, 0, sizeof(*out_prepared));
    set_api_status_error(status, SC_API_ERR_ARGUMENT);
    if (!out_prepared || !valid_track_id_arg(id))
        return SC_API_ERR_ARGUMENT;

    char path[64];
    snprintf(path, sizeof(path), "/tracks/%s", id);
    char *body = NULL;
    size_t body_len = 0;
    sc_api_status local_status;
    sc_api_status *use_status = status ? status : &local_status;
    sc_api_result result = sc_api_get(transport, root, path, NULL, 0, 0, &body, &body_len,
                                      use_status);
    if (result != SC_API_OK) {
        free(body);
        return result;
    }

    json_val doc;
    if (!parse_json_document(body, body_len, &doc)) {
        free(body);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    if (doc.type != JV_OBJ) {
        json_free(&doc);
        free(body);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }

    sc_track track;
    sc_api_result track_result = SC_API_OK;
    if (!normalize_track(&doc, &track, &track_result)) {
        json_free(&doc);
        free(body);
        set_status_error_code(status, track_result);
        return track_result;
    }
    if (strcmp(track.id, id) != 0) {
        sc_track_free(&track);
        json_free(&doc);
        free(body);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }

    sc_transcoding transcoding;
    const char *reason = select_transcoding_from_doc(&doc, track.duration_ms, &transcoding);
    if (reason) {
        sc_track_free(&track);
        json_free(&doc);
        free(body);
        out_prepared->unavailable_reason = reason;
        set_status_error_code(status, SC_API_ERR_UNAVAILABLE);
        return SC_API_ERR_UNAVAILABLE;
    }

    char auth[SC_TRACK_AUTH_MAX + 1];
    memset(auth, 0, sizeof(auth));
    bool has_auth = false;
    const json_val *auth_val = json_get(&doc, "track_authorization");
    if (auth_val && auth_val->type == JV_STR && auth_val->str && auth_val->str[0]) {
        size_t auth_len = strlen(auth_val->str);
        if (auth_len > SC_TRACK_AUTH_MAX) {
            memset(auth, 0, sizeof(auth));
            sc_transcoding_reset(&transcoding);
            sc_track_free(&track);
            json_free(&doc);
            free(body);
            set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
            return SC_API_ERR_UPSTREAM_ERROR;
        }
        memcpy(auth, auth_val->str, auth_len + 1);
        has_auth = true;
    }

    char media_path[SC_HTTP_MAX_URL];
    bool media_path_ok = transcoding_api_path(transcoding.url, media_path,
                                              sizeof(media_path));
    json_free(&doc);
    free(body);
    body = NULL;
    if (!media_path_ok) {
        memset(auth, 0, sizeof(auth));
        sc_transcoding_reset(&transcoding);
        sc_track_free(&track);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }

    sc_api_param params[1];
    size_t param_count = 0;
    if (has_auth) {
        params[0].name = "track_authorization";
        params[0].value = auth;
        param_count = 1;
    }
    char *media_body = NULL;
    size_t media_body_len = 0;
    result = sc_api_get(transport, root, media_path,
                        param_count ? params : NULL, param_count, 0,
                        &media_body, &media_body_len, use_status);
    memset(auth, 0, sizeof(auth));
    if (result != SC_API_OK) {
        free(media_body);
        if (result == SC_API_ERR_ARGUMENT || result == SC_API_ERR_NOT_FOUND)
            result = SC_API_ERR_UPSTREAM_ERROR;
        set_status_error_code(status, result);
        sc_transcoding_reset(&transcoding);
        sc_track_free(&track);
        return result;
    }

    json_val media_doc;
    bool media_parsed = parse_json_document(media_body, media_body_len, &media_doc);
    if (!media_parsed || media_doc.type != JV_OBJ) {
        if (media_parsed)
            json_free(&media_doc);
        free(media_body);
        sc_transcoding_reset(&transcoding);
        sc_track_free(&track);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    const json_val *playlist_val = json_get(&media_doc, "url");
    bool allow_test_hosts = transport && transport->allow_test_hosts;
    bool playlist_ok = playlist_val && playlist_val->type == JV_STR &&
                       playlist_val->str && playlist_val->str[0] &&
                       strlen(playlist_val->str) < SC_HTTP_MAX_URL &&
                       sc_http_validate_url(playlist_val->str,
                                            SC_HTTP_PURPOSE_PLAYBACK,
                                            allow_test_hosts) == SC_HTTP_OK;
    if (playlist_ok) {
        strcpy(transcoding.playlist_url, playlist_val->str);
    } else {
        sc_transcoding_reset(&transcoding);
    }
    json_free(&media_doc);
    free(media_body);
    if (!playlist_ok) {
        sc_track_free(&track);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }

    out_prepared->track = track;
    out_prepared->transcoding = transcoding;
    out_prepared->unavailable_reason = NULL;
    set_status_error_code(status, SC_API_OK);
    return SC_API_OK;
}

static sc_api_result map_cover_failure(sc_http_result hr, const sc_http_response *response,
                                       sc_api_status *status)
{
    if (status) {
        memset(status, 0, sizeof(*status));
        if (hr == SC_HTTP_ERR_STATUS && response)
            status->status = response->status;
    }
    sc_api_result result;
    if (hr == SC_HTTP_ERR_STATUS && response) {
        if (response->status == 429) {
            if (status)
                status->retry_after = response->retry_after > 0 ? response->retry_after : 0;
            result = SC_API_ERR_RATE_LIMITED;
        } else if (response->status >= 500) {
            if (status)
                status->retry_after = response->retry_after > 0 ? response->retry_after : 0;
            result = SC_API_ERR_SERVICE_UNAVAILABLE;
        } else {
            result = SC_API_ERR_UPSTREAM_ERROR;
        }
    } else if (hr == SC_HTTP_ERR_NO_MEMORY) {
        result = SC_API_ERR_NO_MEMORY;
    } else if (hr == SC_HTTP_ERR_TOO_LARGE || hr == SC_HTTP_ERR_ABORTED ||
               hr == SC_HTTP_ERR_ARGUMENT || hr == SC_HTTP_ERR_INVALID_URL ||
               hr == SC_HTTP_ERR_FORBIDDEN_URL) {
        result = SC_API_ERR_UPSTREAM_ERROR;
    } else {
        result = SC_API_ERR_SERVICE_UNAVAILABLE;
    }
    if (status)
        status->result = result;
    return result;
}

sc_api_result sc_cover(const sc_http_transport *transport, const char *root,
                       const char *id, sc_cover_image *out_cover,
                       sc_api_status *status)
{
    if (out_cover)
        memset(out_cover, 0, sizeof(*out_cover));
    set_api_status_error(status, SC_API_ERR_ARGUMENT);
    if (!out_cover || !valid_track_id_arg(id))
        return SC_API_ERR_ARGUMENT;

    char path[64];
    snprintf(path, sizeof(path), "/tracks/%s", id);
    char *body = NULL;
    size_t body_len = 0;
    sc_api_status local_status;
    sc_api_status *use_status = status ? status : &local_status;
    sc_api_result result = sc_api_get(transport, root, path, NULL, 0, 0, &body, &body_len,
                                      use_status);
    if (result != SC_API_OK) {
        free(body);
        return result;
    }

    json_val doc;
    if (!parse_json_document(body, body_len, &doc)) {
        free(body);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    if (doc.type != JV_OBJ) {
        json_free(&doc);
        free(body);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    sc_track track;
    sc_api_result track_result = SC_API_OK;
    if (!normalize_track(&doc, &track, &track_result)) {
        json_free(&doc);
        free(body);
        set_status_error_code(status, track_result);
        return track_result;
    }
    bool id_match = strcmp(track.id, id) == 0;
    bool has_cover = track.has_cover;
    sc_track_free(&track);
    if (!id_match) {
        json_free(&doc);
        free(body);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    if (!has_cover) {
        json_free(&doc);
        free(body);
        set_status_error_code(status, SC_API_ERR_NO_COVER);
        return SC_API_ERR_NO_COVER;
    }
    const json_val *art_val = json_get(&doc, "artwork_url");
    if (!json_starts_https(art_val) || strlen(art_val->str) >= SC_HTTP_MAX_URL) {
        json_free(&doc);
        free(body);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    char art_url[SC_HTTP_MAX_URL];
    strcpy(art_url, art_val->str);
    json_free(&doc);
    free(body);
    body = NULL;

    if (sc_http_validate_url(art_url, SC_HTTP_PURPOSE_COVER, false) != SC_HTTP_OK) {
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }

    sc_http_request request;
    memset(&request, 0, sizeof(request));
    request.url = art_url;
    request.purpose = SC_HTTP_PURPOSE_COVER;
    request.max_bytes = SC_COVER_MAX_BYTES;
    request.root = root;
    char *image = NULL;
    size_t image_len = 0;
    sc_http_response response;
    memset(&response, 0, sizeof(response));
    sc_http_result hr = sc_http_get_text(transport, &request, &image, &image_len, &response);
    if (hr != SC_HTTP_OK) {
        free(image);
        return map_cover_failure(hr, &response, status);
    }

    const unsigned char *bytes = (const unsigned char *)image;
    const char *mime = NULL;
    if (image_len >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF) {
        mime = "image/jpeg";
    } else if (image_len >= 8 &&
               !memcmp(bytes, "\x89PNG\r\n\x1a\n", 8)) {
        mime = "image/png";
    }
    if (!mime) {
        free(image);
        set_status_error_code(status, SC_API_ERR_UPSTREAM_ERROR);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    out_cover->data = (unsigned char *)image;
    out_cover->len = image_len;
    snprintf(out_cover->mime_type, sizeof(out_cover->mime_type), "%s", mime);
    set_status_error_code(status, SC_API_OK);
    return SC_API_OK;
}
