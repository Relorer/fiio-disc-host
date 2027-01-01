#ifndef FIIO_TEST_SOUNDCLOUD_MOCK_TRANSPORT_H
#define FIIO_TEST_SOUNDCLOUD_MOCK_TRANSPORT_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Returned by sc_mock_transport_get when no fixture route matches. No network
 * transport is linked into the test binary: an unmatched request never leaves
 * the process. */
#define SC_MOCK_UNMATCHED (-1)

typedef struct sc_mock_transport sc_mock_transport;

typedef struct {
    int status;
    char *body;
    size_t body_len;
    char content_type[128];
    long retry_after;
    const char *route;
} sc_mock_response;

/* Loads <fixtures_dir>/routes.json and the fixture files it references.
 * Returns NULL and writes a diagnostic to stderr on malformed fixtures. */
sc_mock_transport *sc_mock_transport_load(const char *fixtures_dir);
void sc_mock_transport_free(sc_mock_transport *mock);

/* Matches scheme://host/path exactly and every required query pair after
 * percent-decoding; extra caller query parameters (client_id, secret_token,
 * ...) are ignored. The matched file is returned in *out and must be released
 * with sc_mock_response_free. */
int sc_mock_transport_get(sc_mock_transport *mock, const char *url, sc_mock_response *out);
void sc_mock_response_free(sc_mock_response *out);

int sc_mock_transport_requests(const sc_mock_transport *mock);
const char *sc_mock_transport_last_error(const sc_mock_transport *mock);

#ifdef __cplusplus
}
#endif

#endif /* FIIO_TEST_SOUNDCLOUD_MOCK_TRANSPORT_H */
