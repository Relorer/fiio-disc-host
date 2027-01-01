#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "soundcloud_session.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>

#if defined(__linux__)
#include <sys/random.h>
#endif

typedef struct sc_session_entry {
    char id[SC_SESSION_ID_LEN + 1];
    char quality[SC_TRANSCODING_PRESET_MAX];
    int64_t duration_ms;
    bool has_init;
    size_t part_count;
    size_t index_bytes;
    sc_hls_part *parts;
    int64_t last_used_ms;
    unsigned refs;
    bool linked;
    struct sc_session_entry *prev;
    struct sc_session_entry *next;
} sc_session_entry;

struct sc_sessions {
    pthread_mutex_t mu;
    sc_session_entry *head; /* most recently used */
    sc_session_entry *tail; /* least recently used */
    size_t count;
    size_t total_index_bytes;
    uint32_t max_sessions;
    size_t max_index_bytes;
    int64_t ttl_ms;
    int64_t (*now_ms)(void *ctx);
    void *now_ctx;
};

static int64_t monotonic_now_ms(void *ctx)
{
    (void)ctx;
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0)
        return 0;
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000L);
}

const char *sc_session_result_name(sc_session_result result)
{
    switch (result) {
    case SC_SESSION_OK:
        return "ok";
    case SC_SESSION_ERR_BAD_REQUEST:
        return "bad_request";
    case SC_SESSION_ERR_NOT_FOUND:
        return "session_not_found";
    case SC_SESSION_ERR_EXPIRED:
        return "session_expired";
    case SC_SESSION_ERR_RATE_LIMITED:
        return "rate_limited";
    case SC_SESSION_ERR_UPSTREAM_ERROR:
        return "upstream_error";
    case SC_SESSION_ERR_UNAVAILABLE:
        return "upstream_unavailable";
    case SC_SESSION_ERR_ABORTED:
        return "aborted";
    case SC_SESSION_ERR_NO_MEMORY:
        return "no_memory";
    }
    return "unknown";
}

const char *sc_session_error_code(sc_session_result result)
{
    if (result == SC_SESSION_ERR_NO_MEMORY)
        return "upstream_error";
    return sc_session_result_name(result);
}

int sc_session_error_http_status(sc_session_result result)
{
    switch (result) {
    case SC_SESSION_OK:
        return 200;
    case SC_SESSION_ERR_BAD_REQUEST:
        return 400;
    case SC_SESSION_ERR_NOT_FOUND:
        return 404;
    case SC_SESSION_ERR_EXPIRED:
        return 410;
    case SC_SESSION_ERR_RATE_LIMITED:
        return 429;
    case SC_SESSION_ERR_UPSTREAM_ERROR:
    case SC_SESSION_ERR_NO_MEMORY:
        return 502;
    case SC_SESSION_ERR_UNAVAILABLE:
        return 503;
    case SC_SESSION_ERR_ABORTED:
        return 0;
    }
    return 502;
}

static void set_api_status(sc_api_status *status, sc_api_result result, int upstream_status,
                           long retry_after)
{
    if (!status)
        return;
    memset(status, 0, sizeof(*status));
    status->result = result;
    status->status = upstream_status;
    status->retry_after = retry_after;
}

static void set_session_status(sc_session_status *status, int upstream_status, long retry_after)
{
    if (!status)
        return;
    memset(status, 0, sizeof(*status));
    status->upstream_status = upstream_status;
    status->retry_after = retry_after;
}

static bool fill_random(unsigned char *buf, size_t len)
{
#if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__NetBSD__)
    arc4random_buf(buf, len);
    return true;
#else
    size_t offset = 0;
#if defined(__linux__)
    while (offset < len) {
        ssize_t got = getrandom(buf + offset, len - offset, 0);
        if (got > 0) {
            offset += (size_t)got;
            continue;
        }
        if (got < 0 && errno == EINTR)
            continue;
        break;
    }
    if (offset == len)
        return true;
#endif
    int fd = open("/dev/urandom", O_RDONLY);
    if (fd < 0)
        return false;
    while (offset < len) {
        ssize_t got = read(fd, buf + offset, len - offset);
        if (got > 0) {
            offset += (size_t)got;
            continue;
        }
        if (got < 0 && errno == EINTR)
            continue;
        break;
    }
    close(fd);
    return offset == len;
#endif
}

/* ------------------------------------------------------------------ */
/* Session table (protected by sessions->mu)                            */
/* ------------------------------------------------------------------ */

static void free_entry(sc_session_entry *entry)
{
    if (!entry)
        return;
    free(entry->parts);
    free(entry);
}

static void list_unlink(sc_sessions *s, sc_session_entry *entry)
{
    if (entry->prev)
        entry->prev->next = entry->next;
    else
        s->head = entry->next;
    if (entry->next)
        entry->next->prev = entry->prev;
    else
        s->tail = entry->prev;
    entry->prev = NULL;
    entry->next = NULL;
}

static void list_push_front(sc_sessions *s, sc_session_entry *entry)
{
    entry->prev = NULL;
    entry->next = s->head;
    if (s->head)
        s->head->prev = entry;
    else
        s->tail = entry;
    s->head = entry;
}

static void list_move_front(sc_sessions *s, sc_session_entry *entry)
{
    if (s->head == entry)
        return;
    list_unlink(s, entry);
    list_push_front(s, entry);
}

static void entry_release_locked(sc_session_entry *entry)
{
    if (entry->refs == 0)
        return;
    entry->refs--;
    if (entry->refs == 0)
        free_entry(entry);
}

/* Drops the table's ownership reference. Active senders keep their own refs. */
static void entry_remove_locked(sc_sessions *s, sc_session_entry *entry)
{
    if (entry->linked) {
        list_unlink(s, entry);
        entry->linked = false;
        if (s->count > 0)
            s->count--;
        if (s->total_index_bytes >= entry->index_bytes)
            s->total_index_bytes -= entry->index_bytes;
        else
            s->total_index_bytes = 0;
    }
    entry_release_locked(entry);
}

static sc_session_entry *find_locked(sc_sessions *s, const char *id)
{
    for (sc_session_entry *entry = s->head; entry; entry = entry->next) {
        if (!strcmp(entry->id, id))
            return entry;
    }
    return NULL;
}

static bool id_exists_locked(sc_sessions *s, const char *id)
{
    return find_locked(s, id) != NULL;
}

static size_t sweep_locked(sc_sessions *s, int64_t now)
{
    size_t removed = 0;
    sc_session_entry *entry = s->tail;
    while (entry) {
        sc_session_entry *prev = entry->prev;
        if (now >= entry->last_used_ms &&
            now - entry->last_used_ms >= s->ttl_ms) {
            entry_remove_locked(s, entry);
            removed++;
        }
        entry = prev;
    }
    return removed;
}

static int64_t current_time_locked(sc_sessions *s)
{
    return s->now_ms ? s->now_ms(s->now_ctx) : 0;
}

sc_sessions *sc_sessions_create(const sc_session_config *config)
{
    sc_sessions *sessions = calloc(1, sizeof(*sessions));
    if (!sessions)
        return NULL;
    if (pthread_mutex_init(&sessions->mu, NULL) != 0) {
        free(sessions);
        return NULL;
    }
    sessions->max_sessions =
        config && config->max_sessions ? config->max_sessions
                                       : SC_SESSION_DEFAULT_MAX_SESSIONS;
    sessions->max_index_bytes =
        config && config->max_index_bytes ? config->max_index_bytes
                                          : SC_SESSION_DEFAULT_MAX_INDEX_BYTES;
    sessions->ttl_ms = config && config->ttl_ms > 0 ? config->ttl_ms
                                                    : SC_SESSION_DEFAULT_TTL_MS;
    sessions->now_ms = config && config->now_ms ? config->now_ms : monotonic_now_ms;
    sessions->now_ctx = config ? config->now_ctx : NULL;
    return sessions;
}

void sc_sessions_destroy(sc_sessions *sessions)
{
    if (!sessions)
        return;
    pthread_mutex_lock(&sessions->mu);
    sc_session_entry *entry = sessions->head;
    while (entry) {
        sc_session_entry *next = entry->next;
        free_entry(entry);
        entry = next;
    }
    sessions->head = NULL;
    sessions->tail = NULL;
    sessions->count = 0;
    sessions->total_index_bytes = 0;
    pthread_mutex_unlock(&sessions->mu);
    pthread_mutex_destroy(&sessions->mu);
    free(sessions);
}

void sc_sessions_stats(sc_sessions *sessions, sc_session_stats *out)
{
    if (!out)
        return;
    memset(out, 0, sizeof(*out));
    if (!sessions)
        return;
    pthread_mutex_lock(&sessions->mu);
    int64_t now = current_time_locked(sessions);
    sweep_locked(sessions, now);
    out->count = sessions->count;
    out->index_bytes = sessions->total_index_bytes;
    pthread_mutex_unlock(&sessions->mu);
}

size_t sc_sessions_sweep(sc_sessions *sessions)
{
    if (!sessions)
        return 0;
    pthread_mutex_lock(&sessions->mu);
    int64_t now = current_time_locked(sessions);
    size_t removed = sweep_locked(sessions, now);
    pthread_mutex_unlock(&sessions->mu);
    return removed;
}

void sc_session_close(sc_sessions *sessions, const char *session_id)
{
    if (!sessions || !session_id || !session_id[0])
        return;
    pthread_mutex_lock(&sessions->mu);
    int64_t now = current_time_locked(sessions);
    sweep_locked(sessions, now);
    sc_session_entry *entry = find_locked(sessions, session_id);
    if (entry)
        entry_remove_locked(sessions, entry);
    pthread_mutex_unlock(&sessions->mu);
}

static sc_api_result store_index(sc_sessions *sessions, const sc_prepared_session *meta,
                                 sc_hls_index *index, sc_api_status *status,
                                 sc_prepared_session *out)
{
    if (index->count == 0 || !index->parts) {
        set_api_status(status, SC_API_ERR_UPSTREAM_ERROR, 0, 0);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    if (index->count > SIZE_MAX / sizeof(sc_hls_part)) {
        set_api_status(status, SC_API_ERR_NO_MEMORY, 0, 0);
        return SC_API_ERR_NO_MEMORY;
    }
    size_t index_bytes = index->count * sizeof(sc_hls_part);
    if (index_bytes > sessions->max_index_bytes) {
        set_api_status(status, SC_API_ERR_NO_MEMORY, 0, 0);
        return SC_API_ERR_NO_MEMORY;
    }

    pthread_mutex_lock(&sessions->mu);
    int64_t now = current_time_locked(sessions);
    sweep_locked(sessions, now);

    /* Evict least-recently-used entries until the new session fits both caps.
     * Detached active transfers keep their own references to their parts. */
    while (sessions->count >= sessions->max_sessions ||
           sessions->total_index_bytes > sessions->max_index_bytes - index_bytes) {
        sc_session_entry *victim = sessions->tail;
        if (!victim)
            break;
        entry_remove_locked(sessions, victim);
    }

    char id[SC_SESSION_ID_LEN + 1];
    bool unique = false;
    for (int attempt = 0; attempt < 32 && !unique; ++attempt) {
        unsigned char bytes[SC_SESSION_ID_LEN / 2];
        if (!fill_random(bytes, sizeof(bytes)))
            break;
        static const char hex[] = "0123456789abcdef";
        for (size_t i = 0; i < sizeof(bytes); ++i) {
            id[i * 2] = hex[bytes[i] >> 4];
            id[i * 2 + 1] = hex[bytes[i] & 0x0f];
        }
        id[SC_SESSION_ID_LEN] = '\0';
        if (!id_exists_locked(sessions, id))
            unique = true;
    }
    if (!unique) {
        pthread_mutex_unlock(&sessions->mu);
        set_api_status(status, SC_API_ERR_NO_MEMORY, 0, 0);
        return SC_API_ERR_NO_MEMORY;
    }

    sc_session_entry *entry = calloc(1, sizeof(*entry));
    if (!entry) {
        pthread_mutex_unlock(&sessions->mu);
        set_api_status(status, SC_API_ERR_NO_MEMORY, 0, 0);
        return SC_API_ERR_NO_MEMORY;
    }
    memcpy(entry->id, id, sizeof(entry->id));
    snprintf(entry->quality, sizeof(entry->quality), "%s", meta->quality);
    entry->duration_ms = meta->duration_ms;
    entry->has_init = meta->has_init;
    entry->part_count = index->count;
    entry->index_bytes = index_bytes;
    entry->parts = index->parts;
    index->parts = NULL;
    entry->last_used_ms = now;
    entry->refs = 1;
    entry->linked = true;
    list_push_front(sessions, entry);
    sessions->count++;
    sessions->total_index_bytes += index_bytes;

    memset(out, 0, sizeof(*out));
    memcpy(out->session, id, sizeof(out->session));
    snprintf(out->quality, sizeof(out->quality), "%s", meta->quality);
    out->part_count = meta->part_count;
    out->duration_ms = meta->duration_ms;
    out->has_init = meta->has_init;
    pthread_mutex_unlock(&sessions->mu);
    set_api_status(status, SC_API_OK, 200, 0);
    return SC_API_OK;
}

/* ------------------------------------------------------------------ */
/* Playlist fetch and prepare->session                                  */
/* ------------------------------------------------------------------ */

static sc_api_result map_playlist_failure(sc_http_result hr, const sc_http_response *response,
                                          sc_api_status *status)
{
    int upstream_status = 0;
    long retry_after = 0;
    if (hr == SC_HTTP_ERR_STATUS && response) {
        upstream_status = response->status;
        if (upstream_status == 429 || upstream_status >= 500)
            retry_after = response->retry_after > 0 ? response->retry_after : 0;
        sc_api_result mapped;
        if (upstream_status == 404)
            mapped = SC_API_ERR_NOT_FOUND;
        else if (upstream_status == 429)
            mapped = SC_API_ERR_RATE_LIMITED;
        else if (upstream_status >= 500)
            mapped = SC_API_ERR_SERVICE_UNAVAILABLE;
        else
            mapped = SC_API_ERR_UPSTREAM_ERROR; /* 401/403/410 expired signed playlist */
        set_api_status(status, mapped, upstream_status, retry_after);
        return mapped;
    }
    sc_api_result mapped;
    switch (hr) {
    case SC_HTTP_ERR_TIMEOUT:
    case SC_HTTP_ERR_TLS:
    case SC_HTTP_ERR_TRANSPORT:
    case SC_HTTP_ERR_FORBIDDEN_ADDR:
        mapped = SC_API_ERR_SERVICE_UNAVAILABLE;
        break;
    case SC_HTTP_ERR_NO_MEMORY:
        mapped = SC_API_ERR_NO_MEMORY;
        break;
    default:
        mapped = SC_API_ERR_UPSTREAM_ERROR;
        break;
    }
    set_api_status(status, mapped, upstream_status, retry_after);
    return mapped;
}

static char *fetch_playlist_text(const sc_http_transport *transport, const char *root,
                                 const char *url, size_t *out_len, sc_http_response *response,
                                 sc_api_status *status, sc_api_result *out_result)
{
    sc_http_request request;
    memset(&request, 0, sizeof(request));
    request.url = url;
    request.purpose = SC_HTTP_PURPOSE_PLAYBACK;
    request.max_bytes = SC_HLS_MAX_BYTES;
    request.root = root;

    char *body = NULL;
    size_t body_len = 0;
    memset(response, 0, sizeof(*response));
    sc_http_result hr = sc_http_get_text(transport, &request, &body, &body_len, response);
    if (hr != SC_HTTP_OK) {
        free(body);
        *out_result = map_playlist_failure(hr, response, status);
        return NULL;
    }
    *out_len = body_len;
    *out_result = SC_API_OK;
    return body;
}

static sc_api_result fetch_and_parse_playlist(const sc_http_transport *transport,
                                              const char *root, sc_prepared_track *prepared,
                                              sc_hls_index *out_index, sc_api_status *status)
{
    memset(out_index, 0, sizeof(*out_index));
    bool allow_test_hosts = transport && transport->allow_test_hosts;
    sc_hls_parse_options options;
    memset(&options, 0, sizeof(options));
    options.allow_test_hosts = allow_test_hosts;
    options.allow_master = true;
    options.expected_duration_ms = prepared->track.duration_ms;
    if (options.expected_duration_ms < 0) {
        set_api_status(status, SC_API_ERR_ARGUMENT, 0, 0);
        return SC_API_ERR_ARGUMENT;
    }

    char base[SC_HTTP_MAX_URL];
    snprintf(base, sizeof(base), "%s", prepared->transcoding.playlist_url);
    if (!base[0]) {
        set_api_status(status, SC_API_ERR_ARGUMENT, 0, 0);
        return SC_API_ERR_ARGUMENT;
    }

    sc_http_response response;
    sc_api_result fetch_result = SC_API_OK;
    size_t body_len = 0;
    char *body = fetch_playlist_text(transport, root, base, &body_len, &response, status,
                                     &fetch_result);
    if (!body)
        return fetch_result;

    sc_hls_result hres =
        sc_hls_parse_playlist(base, body, body_len, &options, out_index);
    free(body);
    body = NULL;

    if (hres == SC_HLS_NEED_VARIANT) {
        char variant[SC_HLS_MAX_URL];
        memcpy(variant, out_index->variant_url, sizeof(variant));
        sc_hls_index_free(out_index);
        snprintf(base, sizeof(base), "%s", variant);
        body = fetch_playlist_text(transport, root, base, &body_len, &response, status,
                                   &fetch_result);
        if (!body)
            return fetch_result;
        options.allow_master = false;
        hres = sc_hls_parse_playlist(base, body, body_len, &options, out_index);
        free(body);
    }

    if (hres != SC_HLS_OK) {
        sc_hls_index_free(out_index);
        set_api_status(status, SC_API_ERR_UPSTREAM_ERROR, 0, 0);
        return SC_API_ERR_UPSTREAM_ERROR;
    }
    return SC_API_OK;
}

sc_api_result sc_session_open(sc_sessions *sessions, const sc_http_transport *transport,
                              const char *root, sc_prepared_track *prepared,
                              sc_prepared_session *out, sc_api_status *status)
{
    if (out)
        memset(out, 0, sizeof(*out));
    set_api_status(status, SC_API_ERR_ARGUMENT, 0, 0);
    if (!sessions || !prepared || !out) {
        set_api_status(status, SC_API_ERR_ARGUMENT, 0, 0);
        return SC_API_ERR_ARGUMENT;
    }

    sc_hls_index index;
    sc_api_result result = fetch_and_parse_playlist(transport, root, prepared, &index, status);
    if (result != SC_API_OK) {
        sc_hls_index_free(&index);
        return result;
    }

    prepared->transcoding.has_init_known = true;
    prepared->transcoding.has_init = index.has_init;

    sc_prepared_session meta;
    memset(&meta, 0, sizeof(meta));
    snprintf(meta.quality, sizeof(meta.quality), "%s", prepared->transcoding.preset);
    meta.part_count = index.count;
    meta.duration_ms = prepared->track.duration_ms;
    meta.has_init = index.has_init;

    result = store_index(sessions, &meta, &index, status, out);
    if (result != SC_API_OK) {
        sc_hls_index_free(&index);
        memset(out, 0, sizeof(*out));
    }
    return result;
}

sc_api_result sc_session_prepare(sc_sessions *sessions, const sc_http_transport *transport,
                                 const char *root, const char *id,
                                 sc_prepared_session *out, sc_api_status *status)
{
    if (out)
        memset(out, 0, sizeof(*out));
    set_api_status(status, SC_API_ERR_ARGUMENT, 0, 0);
    if (!sessions || !out || !id) {
        set_api_status(status, SC_API_ERR_ARGUMENT, 0, 0);
        return SC_API_ERR_ARGUMENT;
    }

    sc_prepared_track prepared;
    memset(&prepared, 0, sizeof(prepared));
    sc_api_status local_status;
    sc_api_status *use_status = status ? status : &local_status;
    sc_api_result result = sc_prepare_track(transport, root, id, &prepared, use_status);
    if (result == SC_API_OK)
        result = sc_session_open(sessions, transport, root, &prepared, out, use_status);
    sc_prepared_track_free(&prepared);
    return result;
}

/* ------------------------------------------------------------------ */
/* Streaming part delivery                                              */
/* ------------------------------------------------------------------ */

typedef struct {
    const sc_http_sink *target;
    bool aborted;
} chunk_sink_ctx;

static int chunk_forward(void *userdata, const unsigned char *data, size_t len)
{
    chunk_sink_ctx *ctx = userdata;
    while (len > 0) {
        size_t take = len > SC_SESSION_CHUNK_BYTES ? SC_SESSION_CHUNK_BYTES : len;
        if (ctx->target->write(ctx->target->userdata, data, take) != 0) {
            ctx->aborted = true;
            return 1;
        }
        data += take;
        len -= take;
    }
    return 0;
}

static bool parse_index_text(const char *text, uint64_t *out)
{
    if (!text || !text[0])
        return false;
    uint64_t value = 0;
    for (const char *p = text; *p; ++p) {
        if (*p < '0' || *p > '9')
            return false;
        uint64_t digit = (uint64_t)(*p - '0');
        if (value > (UINT64_MAX - digit) / 10)
            return false;
        value = value * 10 + digit;
    }
    *out = value;
    return true;
}

static bool parse_content_range_u64(const char **cursor, uint64_t *out)
{
    const char *p = *cursor;
    if (*p < '0' || *p > '9')
        return false;
    uint64_t value = 0;
    while (*p >= '0' && *p <= '9') {
        uint64_t digit = (uint64_t)(*p - '0');
        if (value > (UINT64_MAX - digit) / 10)
            return false;
        value = value * 10 + digit;
        p++;
    }
    *cursor = p;
    *out = value;
    return true;
}

static bool content_range_matches(const char *value, uint64_t offset, uint64_t length)
{
    if (!value || !value[0] || length == 0 || offset > UINT64_MAX - (length - 1))
        return false;
    if (strncasecmp(value, "bytes ", 6) != 0)
        return false;
    const char *p = value + 6;
    uint64_t start = 0;
    if (!parse_content_range_u64(&p, &start) || *p != '-' || start != offset)
        return false;
    p++;
    uint64_t end = 0;
    if (!parse_content_range_u64(&p, &end) || *p != '/')
        return false;
    uint64_t expected_end = offset + length - 1;
    if (end != expected_end)
        return false;
    p++;
    if (*p == '*') {
        p++;
        return *p == '\0';
    }
    uint64_t total = 0;
    if (!parse_content_range_u64(&p, &total) || *p != '\0')
        return false;
    return total > expected_end;
}

static sc_session_result map_part_failure(sc_http_result hr, const sc_http_response *response,
                                          bool *out_expired, sc_session_status *status)
{
    *out_expired = false;
    if (hr == SC_HTTP_ERR_STATUS && response) {
        int upstream_status = response->status;
        int retry_after = response->retry_after > 0 ? (int)response->retry_after : 0;
        switch (upstream_status) {
        case 401:
        case 403:
        case 410:
            *out_expired = true;
            set_session_status(status, upstream_status, response->retry_after);
            return SC_SESSION_ERR_EXPIRED;
        case 429:
            set_session_status(status, upstream_status, response->retry_after);
            return SC_SESSION_ERR_RATE_LIMITED;
        default:
            set_session_status(status, upstream_status,
                               upstream_status >= 500 ? retry_after : 0);
            if (upstream_status >= 500)
                return SC_SESSION_ERR_UNAVAILABLE;
            return SC_SESSION_ERR_UPSTREAM_ERROR;
        }
    }
    switch (hr) {
    case SC_HTTP_ERR_TIMEOUT:
    case SC_HTTP_ERR_TLS:
    case SC_HTTP_ERR_TRANSPORT:
    case SC_HTTP_ERR_FORBIDDEN_ADDR:
        set_session_status(status, 0, 0);
        return SC_SESSION_ERR_UNAVAILABLE;
    default:
        set_session_status(status, 0, 0);
        return SC_SESSION_ERR_UPSTREAM_ERROR;
    }
}

sc_session_result sc_session_send_part(sc_sessions *sessions,
                                       const sc_http_transport *transport,
                                       const char *root,
                                       const char *session_id,
                                       const char *index,
                                       const sc_http_sink *sink,
                                       sc_session_status *status)
{
    set_session_status(status, 0, 0);
    uint64_t part_index = 0;
    if (!parse_index_text(index, &part_index))
        return SC_SESSION_ERR_BAD_REQUEST;
    if (!session_id || !session_id[0])
        return SC_SESSION_ERR_BAD_REQUEST;
    if (!sessions || !sink || !sink->write)
        return SC_SESSION_ERR_BAD_REQUEST;
    if (strlen(session_id) != SC_SESSION_ID_LEN)
        return SC_SESSION_ERR_NOT_FOUND;

    pthread_mutex_lock(&sessions->mu);
    int64_t now = current_time_locked(sessions);
    sweep_locked(sessions, now);
    sc_session_entry *entry = find_locked(sessions, session_id);
    if (!entry) {
        pthread_mutex_unlock(&sessions->mu);
        return SC_SESSION_ERR_NOT_FOUND;
    }
    if (part_index >= entry->part_count) {
        pthread_mutex_unlock(&sessions->mu);
        return SC_SESSION_ERR_BAD_REQUEST;
    }
    entry->last_used_ms = now;
    list_move_front(sessions, entry);
    entry->refs++;
    sc_hls_part part = entry->parts[part_index];
    pthread_mutex_unlock(&sessions->mu);

    sc_session_result result = SC_SESSION_ERR_UPSTREAM_ERROR;
    bool expired = false;
    bool has_range = part.has_byterange;
    if (has_range &&
        (part.range_length == 0 ||
         part.range_length > SC_SESSION_PART_MAX_BYTES ||
         part.range_offset > UINT64_MAX - (part.range_length - 1))) {
        result = SC_SESSION_ERR_UPSTREAM_ERROR;
        goto release;
    }

    sc_http_request request;
    memset(&request, 0, sizeof(request));
    request.url = part.url;
    request.purpose = SC_HTTP_PURPOSE_PLAYBACK;
    request.max_bytes = has_range ? (size_t)part.range_length : SC_SESSION_PART_MAX_BYTES;
    request.root = root;
    if (has_range) {
        request.has_range = true;
        request.range_offset = (uint64_t)part.range_offset;
        request.range_length = (uint64_t)part.range_length;
    }

    chunk_sink_ctx chunk_ctx;
    memset(&chunk_ctx, 0, sizeof(chunk_ctx));
    chunk_ctx.target = sink;
    sc_http_sink chunk_sink = {
        .userdata = &chunk_ctx,
        .write = chunk_forward,
    };
    sc_http_response response;
    memset(&response, 0, sizeof(response));
    sc_http_result hr = sc_http_get(transport, &request, &chunk_sink, &response);

    if (hr != SC_HTTP_OK) {
        if (hr == SC_HTTP_ERR_ABORTED && chunk_ctx.aborted) {
            result = SC_SESSION_ERR_ABORTED;
            set_session_status(status, 0, 0);
        } else {
            result = map_part_failure(hr, &response, &expired, status);
        }
        goto release;
    }

    if (has_range) {
        if (response.status != 206 ||
            !content_range_matches(response.content_range, request.range_offset,
                                   request.range_length) ||
            response.bytes != (size_t)request.range_length) {
            set_session_status(status, response.status, 0);
            result = SC_SESSION_ERR_UPSTREAM_ERROR;
            goto release;
        }
    } else {
        if (response.status != 200 || response.bytes == 0) {
            set_session_status(status, response.status, 0);
            result = SC_SESSION_ERR_UPSTREAM_ERROR;
            goto release;
        }
    }
    set_session_status(status, response.status, 0);
    result = SC_SESSION_OK;

release:
    pthread_mutex_lock(&sessions->mu);
    if (expired)
        entry_remove_locked(sessions, entry);
    entry_release_locked(entry);
    pthread_mutex_unlock(&sessions->mu);
    return result;
}
