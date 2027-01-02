#ifndef FIIO_HOST_SOUNDCLOUD_HTTP_H
#define FIIO_HOST_SOUNDCLOUD_HTTP_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SC_HTTP_MAX_URL 2048
#define SC_HTTP_MAX_REDIRECTS 3
#define SC_HTTP_DEFAULT_CONNECT_TIMEOUT_MS 10000L
#define SC_HTTP_DEFAULT_TRANSFER_TIMEOUT_MS 45000L

typedef enum {
    SC_HTTP_OK = 0,
    SC_HTTP_ERR_ARGUMENT,
    SC_HTTP_ERR_INVALID_URL,
    SC_HTTP_ERR_FORBIDDEN_URL,
    SC_HTTP_ERR_FORBIDDEN_ADDR,
    SC_HTTP_ERR_TOO_MANY_REDIRECTS,
    SC_HTTP_ERR_TIMEOUT,
    SC_HTTP_ERR_TLS,
    SC_HTTP_ERR_TRANSPORT,
    SC_HTTP_ERR_STATUS,
    SC_HTTP_ERR_TOO_LARGE,
    SC_HTTP_ERR_ABORTED,
    SC_HTTP_ERR_NO_MEMORY,
} sc_http_result;

const char *sc_http_result_name(sc_http_result result);

/* Request purposes each have their own strict host/path allowlist. */
typedef enum {
    SC_HTTP_PURPOSE_WEB = 0, /* soundcloud.com pages */
    SC_HTTP_PURPOSE_API,     /* api-v2.soundcloud.com API */
    SC_HTTP_PURPOSE_ASSET,   /* a-v2.sndcdn.com JS assets */
    SC_HTTP_PURPOSE_COVER,   /* i1.sndcdn.com artwork */
    SC_HTTP_PURPOSE_PLAYBACK,/* playback CDN playlists/segments */
} sc_http_purpose;

typedef struct {
    void *userdata;
    /* Receives response body bytes only after status and headers are accepted.
     * Return 0 to continue, any non-zero value to abort the transfer. */
    int (*write)(void *userdata, const unsigned char *data, size_t len);
} sc_http_sink;

typedef struct {
    const char *url;
    sc_http_purpose purpose;
    size_t max_bytes;
    long connect_timeout_ms;  /* 0 => SC_HTTP_DEFAULT_CONNECT_TIMEOUT_MS */
    long transfer_timeout_ms; /* 0 => SC_HTTP_DEFAULT_TRANSFER_TIMEOUT_MS */
    const char *root;         /* share root with shipped ca-certificates.crt */
    /* Optional single inclusive byte range (Range: bytes=offset-(offset+length-1)).
     * Both fields are ignored unless has_range is true. */
    bool has_range;
    uint64_t range_offset;
    uint64_t range_length;
} sc_http_request;

typedef struct {
    int status;               /* HTTP status code, 0 before a response */
    char content_type[128];
    long retry_after;         /* Retry-After seconds, 0 when absent */
    size_t bytes;             /* body bytes accepted by the sink */
    char content_range[128];  /* Content-Range header value, empty when absent */
} sc_http_response;

/* Result of one HTTP request without following redirects. */
typedef struct {
    int status;
    long long content_length; /* -1 when the header is absent */
    char content_type[128];
    char location[SC_HTTP_MAX_URL];
    long retry_after;
    size_t bytes;             /* body bytes passed to the sink */
    char content_range[128];  /* Content-Range header value, empty when absent */
} sc_http_transport_response;

typedef struct {
    /* Performs one HTTPS GET without redirects after sc_http_get validated the
     * URL. Must not call sink for non-2xx responses or failed checks. */
    sc_http_result (*perform)(void *ctx, const sc_http_request *request,
                              const char *url, const sc_http_sink *sink,
                              sc_http_transport_response *out);
    void *ctx;
    /* Permits the fixture playback host; production leaves this false. */
    bool allow_test_hosts;
    /* Optional pre-connect resolve hook for injected transports. The built-in
     * libcurl transport checks the actual socket address instead. */
    sc_http_result (*resolve)(void *ctx, const char *host, char *ip, size_t ip_size);
} sc_http_transport;

/* Offline test hook: replaces the transport used when sc_http_get() is called
 * with transport == NULL. Passing NULL restores the built-in libcurl transport.
 * Set it before starting requests (the value is read atomically per call). */
void sc_http_set_default_transport(const sc_http_transport *transport);
const sc_http_transport *sc_http_default_transport(void);

/* Offline test hook: overrides the monotonic millisecond clock used for the
 * per-request redirect deadline. Passing NULL restores CLOCK_MONOTONIC. Set it
 * before starting requests. */
void sc_http_set_clock_for_tests(uint64_t (*clock_ms)(void));

/* transport == NULL selects the default transport installed by
 * sc_http_set_default_transport(), or the built-in libcurl transport (when
 * compiled in) if none was installed.
 * 3xx redirects are followed, at most SC_HTTP_MAX_REDIRECTS (3), and every hop
 * is validated again against the purpose allowlist and address policy. The
 * request transfer timeout (or default) is a deadline for the whole redirect
 * chain: each hop receives only the time remaining before it, and
 * SC_HTTP_ERR_TIMEOUT is returned without another hop once it expires.
 * Non-2xx final status returns SC_HTTP_ERR_STATUS with response->status set. */
sc_http_result sc_http_get(const sc_http_transport *transport,
                           const sc_http_request *request,
                           const sc_http_sink *sink,
                           sc_http_response *response);

/* Bounded in-memory sink; capacity grows up to limit bytes plus NUL. */
typedef struct {
    unsigned char *data;
    size_t len;
    size_t capacity;
    size_t limit;
} sc_http_buffer;

void sc_http_buffer_init(sc_http_buffer *buffer, size_t limit);
void sc_http_buffer_free(sc_http_buffer *buffer);
int sc_http_buffer_write(void *userdata, const unsigned char *data, size_t len);

/* Bounded text fetch: returns a NUL-terminated body only on success. Caller
 * frees *out_body. On failure *out_body is NULL and *out_len is 0. */
sc_http_result sc_http_get_text(const sc_http_transport *transport,
                                const sc_http_request *request,
                                char **out_body, size_t *out_len,
                                sc_http_response *response);

/* Validates a URL against the purpose allowlist and the URL policy used by
 * sc_http_get (HTTPS only, no userinfo or non-default ports, no dot segments,
 * host/path allowlist). Performs no network I/O. */
sc_http_result sc_http_validate_url(const char *url, sc_http_purpose purpose,
                                    bool allow_test_hosts);

/* True only for globally routable unicast IPv4/IPv6 addresses. */
bool sc_http_ip_is_public(const char *ip);

#ifdef __cplusplus
}
#endif

#endif /* FIIO_HOST_SOUNDCLOUD_HTTP_H */
